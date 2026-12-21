import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  DomainPluginRegistryFileSchema,
  loadDomainPluginConfig,
  saveDomainPluginConfig,
} from "../../../../platform/config/registryCore.js";
import { ResourceDisabledError } from "../../../../platform/config/runtimeContext.js";
import {
  CREATION_MODE_ADVISORY,
  CreationProjectSchema,
  CreativeProposalBundleSchema,
  MetaPromptBriefSchema,
  PlanTaskRecordSchema,
  ProjectBibleSchema,
  type PromptRefInput,
  type PromptSpecInput,
  PromptSpecInputSchema,
  type ReferenceBindingRecord,
  StylePackSpecSchema,
  TargetCapabilityDescriptorSchema,
  UserStylePackSchema,
  type VideoGenMode,
} from "../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import { buildMcpErrorResult } from "../../../../platform/mcp/errorEnvelope.js";
import { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  applyUserStylePack,
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../platform/prompt/methodology.js";
import { readDomainSkill } from "../../../../platform/skills/loader.js";
import { PersistedWorkerJobManager } from "../../../../platform/workers/index.js";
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
import { computeDirectoryHash } from "../shared/hash.js";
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
import {
  applyShotPreset,
  renderImageTemplate,
  renderManimScene,
  renderShader,
} from "../shared/productionPresets.js";
import { compileStoryboardShotPrompts, styleBibleToProjectBible } from "../shared/promptBridge.js";
import { compilePromptBlueprint } from "../shared/promptCompiler/index.js";
import {
  executeReferenceGenerationNode,
  importReference,
  inspectReference,
  promoteReferenceToAsset,
  renderReferenceSheet,
} from "../shared/reference.js";
import {
  importLibraryAsset,
  listPresetCatalogs,
  readResourceLibraryCatalog,
  searchResourceLibrary,
} from "../shared/resourceLibrary.js";
import { defaultTtsProviderRegistry } from "../shared/ttsRegistry.js";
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
import { VideoDomainWorkspaceHandler } from "../video-code/videoWorkspace.js";
import { VideoDiffusionDomainAdapter } from "../video-diffusion/videoDiffusionAdapter.js";
import {
  describeVideoProviderCapabilities,
  routeShotVisualDriver,
} from "../video-diffusion/videoGenProviders.js";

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
    path.join(repoRoot, "domains/media/skills"),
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

  const loadEnabledStylePack = (stylePackId?: string) => {
    if (!stylePackId) return undefined;
    const entry = readLegacyConfig().promptPacks.find((p) => p.id === stylePackId);
    if (!entry) return undefined;
    if (!entry.enabled) {
      throw new ResourceDisabledError("promptPacks", stylePackId);
    }
    const target = resolveContainedPath(repoRoot, entry.rootPath);
    const jsonFile = fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()
      ? path.join(target, "pack.json")
      : target;
    if (!fs.existsSync(jsonFile)) return undefined;
    const raw = JSON.parse(fs.readFileSync(jsonFile, "utf8").replace(/^\uFEFF/, ""));
    const parsed = StylePackSpecSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    const userParsed = UserStylePackSchema.safeParse(raw);
    return userParsed.success ? userParsed.data : undefined;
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
      promptPacks: config.promptPacks,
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
      promptPacks: config.promptPacks.map((p) => ({
        id: p.id,
        enabled: p.enabled,
        priority: p.priority,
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
          return { data: loadDomainPluginConfig(configPath) };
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
      if (action === "configure") {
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
          data: saveDomainPluginConfig({
            configPath,
            nextConfig,
            target: args.target === "base" ? "base" : "local",
            approveEnable: args.approveEnable === true || args.userApprovedEnableToggle === true,
            reason:
              typeof args.reason === "string"
                ? args.reason
                : typeof args.approvalNote === "string"
                  ? args.approvalNote
                  : undefined,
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
                  : "product_promo",
          theme: typeof args.theme === "string" ? (args.theme as any) : undefined,
          aspect: typeof args.aspect === "string" ? (args.aspect as any) : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          creationMode,
          storyboard,
        });
        const customWidth = typeof args.width === "number" ? args.width : undefined;
        const customHeight = typeof args.height === "number" ? args.height : undefined;
        const hasThemeOverrides = args.themeOverrides && typeof args.themeOverrides === "object";
        if (customWidth !== undefined || customHeight !== undefined || hasThemeOverrides) {
          workspace.updateStoryboard(created.id, {
            ...created.storyboard,
            ...(customWidth !== undefined ? { width: customWidth } : {}),
            ...(customHeight !== undefined ? { height: customHeight } : {}),
            ...(hasThemeOverrides ? { themeOverrides: args.themeOverrides as any } : {}),
          });
        }
        const reloaded = workspace.loadProject(created.id);
        return {
          data: {
            projectKind,
            project: reloaded,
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
        return {
          data: store.saveProposalBundle({
            id: typeof args.bundleId === "string" ? args.bundleId : undefined,
            projectId: String(args.projectId ?? "media-default"),
            title: typeof args.title === "string" ? args.title : undefined,
            bundle,
          }),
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
      throw new Error(`Unknown media_ideation action '${action}'`);
    },

    prompt_manage: async (args) => {
      const action = String(args.action ?? "evaluate");
      if (action === "expand_contract") {
        const brief = MetaPromptBriefSchema.parse(
          loadJsonArg(args.brief, args.briefFilePath, "brief"),
        );
        const pack = args.stylePack ? UserStylePackSchema.parse(args.stylePack) : undefined;
        return { data: buildMetaPromptExpansionContract(brief, pack) };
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
        const blueprint = PromptBlueprintInputSchema.parse(
          loadJsonArg(args.blueprint, args.blueprintFilePath, "blueprint"),
        );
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
        const effectiveStylePack = args.stylePack
          ? UserStylePackSchema.parse(args.stylePack)
          : loadEnabledStylePack(project.storyboard.stylePackId);
        const compiled = compileStoryboardShotPrompts(project.storyboard, {
          references: project.references,
          genreGrammar: Array.isArray(args.genreGrammar) ? (args.genreGrammar as any) : undefined,
          sceneLock: typeof args.sceneLock === "string" ? args.sceneLock : undefined,
          defaultVisualDriver:
            typeof args.defaultVisualDriver === "string"
              ? (args.defaultVisualDriver as any)
              : undefined,
          stylePack: effectiveStylePack,
          target: args.target ? TargetCapabilityDescriptorSchema.parse(args.target) : undefined,
        });
        const routing = compiled.spec.shots.map((shot) =>
          routeShotVisualDriver(shot, videoProviders),
        );
        const enrichmentAudit = evaluateMetaPromptEnrichment(compiled.spec, compiled.bible, {
          stylePack: effectiveStylePack,
        });
        return {
          data: {
            ...compiled,
            routing,
            enrichmentAudit,
            audit: enrichmentAudit,
            ...(effectiveStylePack ? { appliedStylePackId: effectiveStylePack.id } : {}),
          },
        };
      }

      const spec = PromptSpecInputSchema.parse(loadJsonArg(args.spec, args.specFilePath, "spec"));
      const pack = args.stylePack ? UserStylePackSchema.parse(args.stylePack) : undefined;
      const baseBible = args.bible ? ProjectBibleSchema.parse(args.bible) : undefined;
      const effectiveBible = pack ? applyUserStylePack(baseBible, pack) : baseBible;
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
        return {
          data: evaluateMetaPromptEnrichment(spec, effectiveBible, {
            stylePack: pack,
            requirePerSceneReference: args.requirePerSceneReference !== false,
            allowCodeOnlyExemption: args.allowCodeOnlyExemption !== false,
          }),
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
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible, { stylePack: pack });
        const record = store.savePromptSpec({
          id: typeof args.specId === "string" ? args.specId : platformShortId("spec"),
          projectId: String(args.projectId ?? "media-default"),
          title: String(args.title ?? "Media Prompt Spec"),
          bible: effectiveBible,
          spec,
          compiled,
        });
        return { data: { record, audit, enrichmentAudit: audit } };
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
        const candidate = args.storyboard ?? project?.storyboard;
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
                    })
                  : analyzeStoryboardDirection(parsed.data),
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
            itemId: String(args.id ?? ""),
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
        const ttsProvider = ttsToolId ? buildProvider(ttsToolId) : undefined;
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
          const effectiveStylePack = args.stylePack
            ? UserStylePackSchema.parse(args.stylePack)
            : loadEnabledStylePack(project.storyboard.stylePackId);
          const baseBible =
            saved?.bible ??
            (args.inheritStyleBible !== false
              ? styleBibleToProjectBible(project.storyboard.styleBible, {
                  category: project.storyboard.category,
                })
              : undefined);
          const effectiveBible = effectiveStylePack
            ? applyUserStylePack(baseBible, effectiveStylePack)
            : baseBible;
          const compiled = compilePromptSpec(rawSpec, { bible: effectiveBible });
          const errors = compiled.lintIssues.filter((issue) => issue.severity === "error");
          if (errors.length > 0 && args.allowLintErrors !== true) {
            throw new Error(
              `PromptSpec validation failed with ${errors.length} error(s): ${errors
                .map((issue) => `[${issue.code}] ${issue.message}`)
                .join("; ")} (fix the issue or pass allowLintErrors=true to override).`,
            );
          }
          prompt = compiled.positivePrompt;
          negativePrompt = negativePrompt ?? (compiled.negativePrompt || undefined);
          if (referenceImages === undefined) {
            const mapped = mapCompiledReferenceBindings(compiled.referenceBindings, rawSpec);
            if (mapped.length > 0) referenceImages = mapped;
          }
        }
        if (!prompt && !args.blueprint) {
          throw new Error(
            "reference_manage(generate) requires 'prompt', 'blueprint', 'promptSpec', or 'promptSpecId'.",
          );
        }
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
          data: outcome,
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
        return { data: await recordWebScene(workspace, projectId, args as any) };
      }
      throw new Error(`Unknown web_capture action '${action}'`);
    },

    media_produce: async (args) => {
      const action = String(args.action ?? "image_template");
      const projectId = String(args.projectId ?? "");
      if (action === "image_template") {
        const res = await renderImageTemplate(workspace, repoRoot, projectId, {
          presetId: String(args.presetId ?? "launch-orbit"),
          props: args.props as Record<string, string> | undefined,
          imageAssetId: typeof args.imageAssetId === "string" ? args.imageAssetId : undefined,
          fontId: typeof args.fontId === "string" ? args.fontId : undefined,
          assetId: typeof args.assetId === "string" ? args.assetId : undefined,
        });
        const abs = workspace.resolveAssetAbsolutePath(projectId, res.asset.id);
        return {
          data: res,
          inlineImages:
            args.returnImage !== false ? [{ path: abs, mimeType: "image/png" }] : undefined,
        };
      }
      if (action === "shader") {
        return { data: await renderShader(workspace, repoRoot, projectId, args as any) };
      }
      if (action === "manim") {
        return { data: await renderManimScene(workspace, repoRoot, projectId, args as any) };
      }
      if (action === "diffusion_video") {
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-media-diff-"));
        const inputsDir = path.join(workDir, "inputs");
        const stagingDir = path.join(workDir, "staging");
        fs.mkdirSync(inputsDir, { recursive: true });
        fs.mkdirSync(stagingDir, { recursive: true });
        try {
          const inputArtifacts: Record<string, any> = {};
          if (args.referencePaths && typeof args.referencePaths === "object") {
            for (const [role, src] of Object.entries(
              args.referencePaths as Record<string, string>,
            )) {
              const abs = path.resolve(src);
              const dest = path.join(inputsDir, path.basename(abs));
              fs.copyFileSync(abs, dest);
              inputArtifacts[role] = {
                artifactId: platformShortId("art"),
                kind: "image_png",
                filename: path.basename(abs),
                sha256: sha256FileStream(dest).sha256,
                stagedInputPath: dest,
                metadata: {},
              };
            }
          }
          const now = new Date().toISOString();
          const project = CreationProjectSchema.parse({
            id: projectId || "media-direct",
            name: "Diffusion Video Direct",
            goal: "Direct diffusion video generation",
            workspaceKinds: ["video"],
            createdAt: now,
            updatedAt: now,
          });
          const task = PlanTaskRecordSchema.parse({
            id: platformShortId("task"),
            planId: "plan-direct",
            projectId: project.id,
            planRevision: 1,
            title: "video.generate_diffusion",
            objective: "Generate diffusion video clip",
            workspaceKind: "video",
            capability: "video.generate_diffusion",
            parameters: {
              prompt: String(args.prompt ?? ""),
              negativePrompt:
                typeof args.negativePrompt === "string" ? args.negativePrompt : undefined,
              mode: (typeof args.mode === "string" ? args.mode : "i2v") as VideoGenMode,
              providerId: typeof args.providerId === "string" ? args.providerId : undefined,
              durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
              aspectRatio: typeof args.aspectRatio === "string" ? args.aspectRatio : undefined,
              model: typeof args.model === "string" ? args.model : undefined,
              generateAudio:
                typeof args.generateAudio === "boolean" ? args.generateAudio : undefined,
              outputFilename:
                typeof args.outputFilename === "string"
                  ? args.outputFilename
                  : "diffusion-clip.mp4",
            },
            outputSpec: { kind: "video_clip" },
            status: "running",
            attemptCount: 1,
            createdAt: now,
            updatedAt: now,
          });
          const res = await diffusionAdapter.executeTask({
            repoRoot,
            dataRoot,
            project,
            task,
            attempt: {
              attemptId: platformShortId("att"),
              projectId: project.id,
              planId: "plan-direct",
              planRevision: 1,
              taskId: task.id,
              attemptNumber: 1,
              ownerId: "media-mcp",
              executorId: diffusionAdapter.id,
              status: "running",
              summary: "",
              inputHashes: {},
              outputArtifactIds: [],
              checkIds: [],
              stagingDir,
              selectionReasons: [],
              startedAt: now,
            },
            workDir,
            inputsDir,
            stagingDir,
            inputArtifacts,
            signal: new AbortController().signal,
          });
          const outDir = resolveDomainOutputRoot({
            dataRoot,
            repoRoot,
            toolName: "media_produce(diffusion_video)",
            projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
            outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
            registeredProjectDir:
              projectId && workspace.projectExists(projectId)
                ? workspace.getProjectPaths(projectId).projectDir
                : undefined,
            subDir: "diffusion",
          }).rootDir;
          fs.mkdirSync(outDir, { recursive: true });
          const stagedFile = path.join(stagingDir, res.submission.outputs[0]!.stagedRelativePath);
          const finalPath = path.join(outDir, path.basename(stagedFile));
          fs.copyFileSync(stagedFile, finalPath);
          return { data: { outputPath: finalPath, submission: res.submission } };
        } finally {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      }
      if (action === "bind_clip") {
        const clipPath = path.resolve(String(args.clipPath ?? ""));
        const shotId = String(args.shotId ?? platformShortId("clip"));
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-media-bind-"));
        const inputsDir = path.join(workDir, "inputs");
        const stagingDir = path.join(workDir, "staging");
        fs.mkdirSync(inputsDir, { recursive: true });
        fs.mkdirSync(stagingDir, { recursive: true });
        try {
          const stagedIn = path.join(inputsDir, path.basename(clipPath));
          fs.copyFileSync(clipPath, stagedIn);
          const now = new Date().toISOString();
          const project = CreationProjectSchema.parse({
            id: projectId,
            name: projectId,
            goal: "Bind clip",
            workspaceKinds: ["video"],
            createdAt: now,
            updatedAt: now,
          });
          const task = PlanTaskRecordSchema.parse({
            id: platformShortId("task"),
            planId: "plan-direct",
            projectId,
            planRevision: 1,
            title: "video.bind_clip",
            objective: "Bind video clip to shot",
            workspaceKind: "video",
            workspaceId: projectId,
            capability: "video.bind_clip",
            parameters: {
              shotId,
              title: typeof args.title === "string" ? args.title : undefined,
              durationInFrames:
                typeof args.durationInFrames === "number" ? args.durationInFrames : undefined,
            },
            outputSpec: { kind: "video_clip" },
            status: "running",
            attemptCount: 1,
            createdAt: now,
            updatedAt: now,
          });
          const res = await videoAdapter.executeTask({
            repoRoot,
            dataRoot,
            project,
            task,
            attempt: {
              attemptId: platformShortId("att"),
              projectId,
              planId: "plan-direct",
              planRevision: 1,
              taskId: task.id,
              attemptNumber: 1,
              ownerId: "media-mcp",
              executorId: videoAdapter.id,
              status: "running",
              summary: "",
              inputHashes: {},
              outputArtifactIds: [],
              checkIds: [],
              stagingDir,
              selectionReasons: [],
              startedAt: now,
            },
            workDir,
            inputsDir,
            stagingDir,
            inputArtifacts: {
              clip: {
                artifactId: platformShortId("art"),
                kind: "video_clip",
                filename: path.basename(clipPath),
                sha256: sha256FileStream(stagedIn).sha256,
                stagedInputPath: stagedIn,
                metadata: {},
              },
            },
            signal: new AbortController().signal,
          });
          const handler = new VideoDomainWorkspaceHandler(workspace, repoRoot);
          for (const patch of res.submission.patches) {
            const applied = await handler.applyPatch(project, patch);
            if (!applied.ok) throw new Error(applied.conflict.message);
          }
          return { data: { bound: true, shotId, submission: res.submission } };
        } finally {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      }
      throw new Error(`Unknown media_produce action '${action}'`);
    },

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
        const reviewInput =
          args.review && typeof args.review === "object"
            ? args.review
            : {
                verdict: String(args.verdict ?? "pass"),
                summary: String(args.summary ?? ""),
                issues: Array.isArray(args.issues) ? args.issues : [],
                affectedShotIds: Array.isArray(args.affectedShotIds) ? args.affectedShotIds : [],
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
        const orch = requireOrchestrator();
        const dispatchOpts = {
          projectId: String(args.projectId ?? ""),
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
          timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
          idleTimeoutSec: typeof args.idleTimeoutSec === "number" ? args.idleTimeoutSec : undefined,
          dryRun: args.dryRun === true,
        };
        if (args.async === false || args.dryRun === true) {
          return { data: await orch.dispatchWorker(dispatchOpts) };
        }
        return { data: { async: true, job: orch.startWorkerJob(dispatchOpts) } };
      }
      if (action === "worker_batch") {
        const orch = requireOrchestrator();
        const tasks = Array.isArray(args.tasks) ? (args.tasks as any[]) : [];
        const batchOpts = {
          projectId: String(args.projectId ?? ""),
          triggeredBy: "external_brain" as const,
          tasks,
          maxConcurrency: typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
          dryRun: args.dryRun === true,
        };
        if (args.async === false || args.dryRun === true) {
          return { data: await orch.dispatchWorkers(batchOpts) };
        }
        return { data: { async: true, ...orch.startWorkerBatch(batchOpts) } };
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
    "prompt-packs": () => {
      const snapshot = ctx.readLegacySnapshot(false);
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "promptPacks").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        styleNeutralBaseline: snapshot.config.promptPacks.length === 0,
        optionalExamplesDir: "examples/style-packs/",
        promptPacks: snapshot.config.promptPacks.map((pack) => ({
          ...pack,
          probe: probeById.get(pack.id),
        })),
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
    "Inspect, preflight, or configure media.plugins.json / v3 plugin registry (imageProviders, videoProviders, audio/media/browser tools) with Option B approval lock.",
    z.object({
      action: z.enum(["info", "registry", "preflight", "configure"]).default("info"),
      scope: z.enum(["domain", "registry"]).optional(),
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
    "Create, inspect, list, or clean media projects (pass absolute projectDir on create so build caches & final outputs stay in the user directory).",
    z.object({
      action: z.enum(["create", "get", "list", "cleanup", "clear_cache"]).default("list"),
      projectId: z.string().optional(),
      projectDir: z
        .string()
        .optional()
        .describe(
          "User's absolute project working directory (required when using default repo dataRoot).",
        ),
      projectKind: z.enum(["image", "video"]).optional(),
      title: z.string().optional(),
      name: z.string().optional(),
      templateId: z.string().optional(),
      category: z.string().optional(),
      theme: z.string().optional(),
      themeOverrides: z.record(z.string(), z.unknown()).optional(),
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
    "Save, list, inspect, or select persisted CreativeProposalBundle proposals for image or video projects.",
    z.object({
      action: z.enum(["save", "get", "list", "select"]).default("list"),
      projectId: z.string().optional(),
      domain: z.enum(["image", "video"]).optional(),
      bundleId: z.string().optional(),
      title: z.string().optional(),
      bundle: z.record(z.string(), z.unknown()).optional(),
      bundleFilePath: z.string().optional(),
      selectedProposalId: z.string().optional(),
      notes: z.string().optional(),
    }),
  );
  register(
    "prompt_manage",
    "Evaluate, compile, expand, save, or list Image/Video prompt specs & blueprints (supports file paths or inline JSON + UserStylePack).",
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
      stylePack: z.record(z.string(), z.unknown()).optional(),
      target: z.record(z.string(), z.unknown()).optional(),
      videoProviderId: z.string().optional(),
      inheritStyleBible: z.boolean().optional(),
      genreGrammar: z.array(z.string()).optional(),
      sceneLock: z.string().optional(),
      defaultVisualDriver: z.string().optional(),
      includeExamplePacks: z.boolean().optional(),
      requirePerSceneReference: z.boolean().optional(),
      allowCodeOnlyExemption: z.boolean().optional(),
    }),
  );
  register(
    "storyboard_manage",
    "Get, replace, upsert/delete shots, set shot props, or validate a project storyboard.",
    z.object({
      action: z
        .enum(["get", "replace", "upsert_shot", "delete_shot", "set_props", "validate"])
        .default("get"),
      projectId: z.string().min(1),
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
    "Author sandboxed custom Remotion TSX shots (single or batch), shared helper modules, or apply shot presets.",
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
    "Import local files or media library assets, delete assets, or prune unused assets.",
    z.object({
      action: z.enum(["import", "import_library", "delete", "prune"]).default("import"),
      projectId: z.string().min(1),
      sourcePath: z.string().optional(),
      source: z.string().optional(),
      id: z.string().optional(),
      assetId: z.string().optional(),
      kind: z.string().optional(),
      filename: z.string().optional(),
    }),
  );
  register(
    "audio_manage",
    "Deterministically analyze audio BPM/beats/drops or synthesize and sync TTS narration/BGM timeline.",
    z.object({
      action: z.enum(["analyze", "sync_timeline"]).default("analyze"),
      projectId: z.string().min(1),
      assetId: z.string().optional(),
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
    "Generate (with promptSpecId + auto referenceBindings), import, inspect, sheet-render, compare, or promote scene references.",
    z.object({
      action: z
        .enum(["generate", "import", "inspect", "sheet", "compare", "promote"])
        .default("inspect"),
      projectId: z.string().min(1),
      referenceId: z.string().optional(),
      promptSpecId: z.string().optional(),
      promptSpec: z.record(z.string(), z.unknown()).optional(),
      blueprint: z.record(z.string(), z.unknown()).optional(),
      stylePack: z.record(z.string(), z.unknown()).optional(),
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
      referenceImages: z.array(z.record(z.string(), z.unknown())).optional(),
      assetId: z.string().optional(),
      frame: z.number().int().nonnegative().optional(),
      scale: z.number().positive().optional(),
      notes: z.string().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "web_capture",
    "Capture deterministic UI screenshots or smooth recorded web demo clips using playwright-core.",
    z.object({
      action: z.enum(["still", "record"]).default("still"),
      projectId: z.string().min(1),
      url: z.string().optional(),
      htmlContent: z.string().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      durationSec: z.number().positive().optional(),
      fps: z.number().int().positive().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "media_produce",
    "Produce Safe-Zone image templates, GLSL shaders, Manim clips, direct diffusion videos (kling/HTTP/ComfyUI), or bind video clips to storyboard shots.",
    z.object({
      action: z
        .enum(["image_template", "shader", "manim", "diffusion_video", "bind_clip"])
        .default("image_template"),
      projectId: z.string().optional(),
      presetId: z.string().optional(),
      props: z.record(z.string(), z.string()).optional(),
      imageAssetId: z.string().optional(),
      fontId: z.string().optional(),
      assetId: z.string().optional(),
      prompt: z.string().optional(),
      negativePrompt: z.string().optional(),
      mode: z.enum(["t2v", "i2v", "first_last", "full_ref"]).optional(),
      providerId: z.string().optional(),
      model: z.string().optional(),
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
    "Render fast shot stills, storyboard preview sheets, shot previews, final MP4s, async job status/cancel, or batch renders (keeps Remotion cache warm; returns inline PNGs).",
    z.object({
      action: z
        .enum(["still", "preview_sheet", "shot", "final", "status", "cancel", "batch"])
        .default("still"),
      projectId: z.string().optional(),
      shotId: z.string().optional(),
      jobId: z.string().optional(),
      async: z.boolean().optional(),
      frame: z.number().int().nonnegative().optional(),
      scale: z.number().positive().optional(),
      ensureAudioTrack: z.boolean().optional(),
      codec: z.string().optional(),
      normalizeLoudness: z.boolean().optional(),
      lutId: z.string().optional(),
      segmented: z.union([z.boolean(), z.literal("auto")]).optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "qc_and_report",
    "Run machine QC + contact-sheet extraction, inspect keyframes, submit visual reviews, and build/show delivery reports (returns inline 3x2 contact-sheet PNG).",
    z.object({
      action: z
        .enum(["verify_qc", "show_qc", "keyframes", "submit_review", "build_report", "show_report"])
        .default("verify_qc"),
      projectId: z.string().min(1),
      sampleMode: z.enum(["even", "uniform", "per_shot"]).optional(),
      requireAudio: z.boolean().optional(),
      cleanupBuild: z.boolean().optional(),
      review: z.record(z.string(), z.unknown()).optional(),
      verdict: z.string().optional(),
      summary: z.string().optional(),
      issues: z.array(z.record(z.string(), z.unknown())).optional(),
      affectedShotIds: z.array(z.string()).optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "worker_and_handoff",
    "Run isolated Zero-MCP media workers or export/import cross-domain agentforge.handoff.v1 asset bundles (e.g. GLB from modeling).",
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
      timeoutSec: z.number().positive().optional(),
      idleTimeoutSec: z.number().positive().optional(),
      async: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      tasks: z.array(z.record(z.string(), z.unknown())).optional(),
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
