import "../platform/drivers/index.js";
import "../resources/src/index.js";
import "../domains/image/src/resourceSubscription.js";
import "../domains/image/src/roleProfiles.js";
import "../domains/video/src/drivers/index.js";
import "../domains/video/src/resourceSubscription.js";
import "../domains/video/src/roleProfiles.js";
import "../domains/modeling/src/drivers/index.js";
import "../domains/modeling/src/resourceSubscription.js";
import "../domains/modeling/src/roleProfiles.js";
import "../domains/game/src/drivers/index.js";
import "../domains/game/src/resourceSubscription.js";
import "../domains/game/src/roleProfiles.js";
import path from "node:path";
import {
  createDefaultGameEngineRegistry,
  type GameEngineRegistry,
  type GodotProbeOptions,
  registerGameDomainExtensions,
} from "../domains/game/src/index.js";
import {
  IMAGE_RESOURCE_SET_IDS,
  ImageDomainAdapter,
  ImageDomainWorkspaceHandler,
  imageResourceSets,
} from "../domains/image/src/index.js";
import {
  createDefaultModelingProviderRegistry,
  ModelingDomainAdapter,
  ModelingDomainWorkspaceHandler,
  type ModelingProviderRegistry,
  modelingResourceSets,
} from "../domains/modeling/src/index.js";
import {
  defaultImageProviderRegistry,
  type ImageProviderRegistry,
} from "../domains/video/src/image/imageProviderRegistry.js";
import {
  AUDIO_TTS_RESOURCE_SET_ID,
  defaultTtsProviderRegistry,
  type TtsProviderRegistry,
} from "../domains/video/src/shared/ttsRegistry.js";
import type { VideoWorkspace } from "../domains/video/src/shared/workspace.js";
import type { QcVerifier } from "../domains/video/src/video-code/qc.js";
import type { VideoRenderer } from "../domains/video/src/video-code/renderer.js";
import { VideoDomainAdapter } from "../domains/video/src/video-code/videoAdapter.js";
import {
  IMAGE_REFERENCE_RESOURCE_SET_ID,
  projectedMultiProviderResourceSets,
  videoResourceSets,
} from "../domains/video/src/video-code/videoProviders.js";
import { VideoDomainWorkspaceHandler } from "../domains/video/src/video-code/videoWorkspace.js";
import { VideoDiffusionDomainAdapter } from "../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import {
  VIDEO_DIFFUSION_RESOURCE_SET_ID,
  videoDiffusionResourceSet,
} from "../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  defaultVideoGenProviderRegistry,
  type VideoGenProviderRegistry,
} from "../domains/video/src/video-diffusion/videoGenRegistry.js";
import { loadRootPluginRegistry } from "../platform/config/index.js";
import { isToolDisabled, ResourceDisabledError } from "../platform/config/runtimeContext.js";
import type {
  ControlGateOption,
  GameEngineDescriptor,
  Plan,
  PlanTaskRecord,
  WorkflowNodeDefinition,
} from "../platform/contracts/index.js";
import {
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
} from "../platform/contracts/index.js";
import {
  type CliWorkerCommandResolver,
  createCliWorkerExecutor,
  createPlatformRuntime,
  type ExternalWorkerExecutor,
  type GateOptionResolver,
  type GateSelectionValidator,
  type PlatformRuntime,
  type ProviderEnabledResolver,
  type WorkflowNodeRegistry,
} from "../platform/orchestration/index.js";
import { seedBuiltInPlanTemplates } from "../platform/orchestration/planTemplates.js";
import {
  defaultResourcePluginRegistry,
  legacyPoolKeyToTagQuery,
  pluginRegistryToUnifiedResources,
} from "../platform/resources/index.js";

registerGameDomainExtensions();

export * from "../domains/game/src/index.js";
export * from "../domains/image/src/index.js";
export * from "../domains/modeling/src/index.js";
export * from "../domains/video/src/video-code/videoAdapter.js";
export * from "../domains/video/src/video-code/videoProviders.js";
export * from "../domains/video/src/video-code/videoWorkspace.js";
export * from "../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
export * from "../domains/video/src/video-diffusion/videoGenProviders.js";
export * from "../domains/video/src/video-diffusion/videoGenRegistry.js";
export * from "../resources/src/imageProviders/registry.js";

function readPluginConfigReadOnly(repoRoot: string, configPath?: string): PluginRegistryConfig {
  return loadRootPluginRegistry(repoRoot, {
    configPath: configPath ?? "resources/registry/agentforge.resources.json",
    defaultConfig: () => PluginRegistryConfigSchema.parse({}),
    hydrateContext: false,
  }).config;
}

export function createDefaultPlatformRuntime(options: {
  repoRoot: string;
  dataRoot: string;
  videoWorkspace: VideoWorkspace;
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  godotProbeOptions?: GodotProbeOptions;
  gameEngineRegistry?: GameEngineRegistry;
  modelingProviderRegistry?: ModelingProviderRegistry;
  imageProviderRegistry?: ImageProviderRegistry;
  ttsProviderRegistry?: TtsProviderRegistry;
  videoGenProviderRegistry?: VideoGenProviderRegistry;
  workflowNodes?: WorkflowNodeRegistry;
  pluginsConfigPath?: string;
  getPluginRegistryConfig?: () => PluginRegistryConfig;
  workerExecutor?: ExternalWorkerExecutor;
  resolveWorkerCommand?: CliWorkerCommandResolver;
  executorLimits?: Record<string, number>;
  ownerId?: string;
}): PlatformRuntime {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot);
  const { videoWorkspace, renderer, qcVerifier } = options;
  const gameEngineRegistry = options.gameEngineRegistry ?? createDefaultGameEngineRegistry();
  const modelingProviderRegistry =
    options.modelingProviderRegistry ?? createDefaultModelingProviderRegistry();
  const imageProviderRegistry = options.imageProviderRegistry ?? defaultImageProviderRegistry;
  const ttsProviderRegistry = options.ttsProviderRegistry ?? defaultTtsProviderRegistry;
  const videoGenProviderRegistry =
    options.videoGenProviderRegistry ?? defaultVideoGenProviderRegistry;
  const readConfig = (): PluginRegistryConfig =>
    options.getPluginRegistryConfig
      ? options.getPluginRegistryConfig()
      : readPluginConfigReadOnly(repoRoot, options.pluginsConfigPath);

  let runtimeRef: PlatformRuntime | undefined;

  const listGameEngines = (): GameEngineDescriptor[] => {
    const probes = runtimeRef ? runtimeRef.adapters.probeAll() : [];
    const descriptors = gameEngineRegistry.describeEngines(probes);
    const config = readConfig();
    return descriptors.map((descriptor) => {
      const slot = config.gameTools.find(
        (tool) => tool.id === descriptor.toolId || tool.engineId === descriptor.engineId,
      );
      const enabled = slot
        ? slot.enabled && !isToolDisabled(descriptor.toolId)
        : descriptor.enabled;
      return {
        ...descriptor,
        enabled,
        available: enabled && descriptor.available,
        ...(enabled
          ? {}
          : { detail: `Engine '${descriptor.toolId}' is disabled in plugin registry` }),
      };
    });
  };

  const resolveGateOptions: GateOptionResolver = (
    node: WorkflowNodeDefinition | undefined,
    task: PlanTaskRecord,
    plan: Plan,
  ): ControlGateOption[] => {
    const gate = task.controlGate;
    const optionSource = gate?.optionSource ?? node?.controlGate?.optionSource;
    const poolKey = gate?.poolKey ?? node?.controlGate?.poolKey;
    const toolCategory = gate?.toolCategory ?? node?.controlGate?.toolCategory;
    const tagQuery = gate?.tagQuery ?? node?.controlGate?.tagQuery;

    if (optionSource === "proposals_bundle") {
      const bundles = runtimeRef?.store.listProposalBundles({ projectId: plan.projectId }) ?? [];
      const latest = bundles[0];
      if (latest) {
        return latest.bundle.proposals.map((proposal) => ({
          id: proposal.id,
          label: proposal.title,
          description: proposal.styleDirection,
          recommended:
            proposal.id.toLowerCase() === latest.bundle.recommendedProposalId.toLowerCase(),
          metadata: {
            bundleId: latest.id,
            flowStructure: proposal.flowStructure,
            tradeoffs: proposal.tradeoffs,
          },
        }));
      }
      return gate?.options.length ? gate.options : (node?.controlGate?.defaultOptions ?? []);
    }

    if (optionSource !== "resource_pool" || (!poolKey && !tagQuery)) {
      return gate?.options.length ? gate.options : (node?.controlGate?.defaultOptions ?? []);
    }

    if (poolKey === "gameTools") {
      return listGameEngines()
        .filter((engine) => engine.enabled)
        .map((engine, index) => ({
          id: engine.engineId,
          label: engine.name,
          description: engine.detail ?? engine.notes,
          poolKey: "gameTools",
          resourceId: engine.toolId,
          adapterId: engine.adapterId,
          skillId: engine.skillId,
          recommended: index === 0,
          metadata: {
            available: engine.available,
            resourceSetIds: engine.resourceSetIds,
            addonToolIds: engine.addonToolIds,
          },
        }));
    }

    const config = readConfig();
    if (poolKey === "modelingTools") {
      const modules = modelingProviderRegistry.list();
      const out: ControlGateOption[] = [];
      for (const mod of modules) {
        if (!mod.toolId) continue;
        const tool = config.modelingTools.find((item) => item.id === mod.toolId);
        if ((tool && !tool.enabled) || isToolDisabled(mod.toolId)) continue;
        out.push({
          id: mod.providerId,
          label: tool?.name ?? mod.name,
          description: tool?.notes || mod.description || undefined,
          poolKey: "modelingTools",
          resourceId: mod.toolId,
          providerId: mod.providerId,
          adapterId: "modeling",
          recommended: out.length === 0,
        });
      }
      for (const tool of config.modelingTools) {
        if (!tool.enabled || isToolDisabled(tool.id)) continue;
        if (modules.some((mod) => mod.toolId === tool.id)) continue;
        out.push({
          id: tool.id,
          label: tool.name,
          description: tool.notes || undefined,
          poolKey: "modelingTools",
          resourceId: tool.id,
          providerId: tool.id,
          adapterId: "modeling",
          recommended: out.length === 0,
        });
      }
      for (const mod of modules) {
        if (mod.toolId) continue;
        out.push({
          id: mod.providerId,
          label: mod.name,
          description: mod.description || undefined,
          poolKey: "modelingTools",
          providerId: mod.providerId,
          adapterId: "modeling",
          recommended: out.length === 0,
        });
      }
      return out;
    }

    const effectiveQuery =
      tagQuery ?? (poolKey ? legacyPoolKeyToTagQuery(poolKey, toolCategory) : undefined);
    if (effectiveQuery) {
      const unified = pluginRegistryToUnifiedResources(config);
      const matches = defaultResourcePluginRegistry.queryResources(unified.resources, {
        ...effectiveQuery,
        onlyEnabled: true,
      });
      if (matches.length > 0) {
        return matches.map(({ entry, effectiveTags }, index) => ({
          id: entry.id,
          label: entry.name,
          description: entry.notes || undefined,
          ...(poolKey ? { poolKey } : {}),
          resourceId: entry.id,
          ...(poolKey === "imageProviders" || poolKey === "videoProviders"
            ? { providerId: entry.id }
            : {}),
          recommended: entry.isDefault || index === 0,
          metadata: { tags: effectiveTags, adapterId: entry.adapterId },
        }));
      }
      if (poolKey === "videoProviders") {
        return [
          {
            id: "code_motion",
            label: "Switch to pure procedural code motion (code_motion)",
            description:
              "All diffusion videoProviders are disabled; either request user approval to enable a diffusion provider or switch to pure procedural code_motion rendering.",
            poolKey: "videoProviders",
            recommended: true,
          },
        ];
      }
      return [];
    }

    return gate?.options.length ? gate.options : (node?.controlGate?.defaultOptions ?? []);
  };

  const validateGateSelection: GateSelectionValidator = (
    node: WorkflowNodeDefinition | undefined,
    task: PlanTaskRecord,
    selectedOptionIds: string[],
  ): void => {
    const gate = task.controlGate;
    const optionSource = gate?.optionSource ?? node?.controlGate?.optionSource;
    const poolKey = gate?.poolKey ?? node?.controlGate?.poolKey;
    const tagQuery = gate?.tagQuery ?? node?.controlGate?.tagQuery;

    if (optionSource === "proposals_bundle") {
      const bundles = runtimeRef?.store.listProposalBundles({ projectId: task.projectId }) ?? [];
      const latest = bundles[0];
      if (latest) {
        const validIds = new Set(latest.bundle.proposals.map((p) => p.id.toLowerCase()));
        for (const selected of selectedOptionIds) {
          if (!validIds.has(selected.toLowerCase())) {
            throw new Error(
              `Unknown proposal option '${selected}' for bundle '${latest.id}' (expected one of: ${latest.bundle.proposals.map((p) => p.id).join(", ")})`,
            );
          }
        }
      }
      return;
    }

    if (optionSource !== "resource_pool" || (!poolKey && !tagQuery)) return;

    const config = readConfig();
    const unified = pluginRegistryToUnifiedResources(config);
    const toolCategory = gate?.toolCategory ?? node?.controlGate?.toolCategory;
    const effectiveQuery =
      tagQuery ?? (poolKey ? legacyPoolKeyToTagQuery(poolKey, toolCategory) : undefined);

    if (poolKey === "gameTools") {
      const engines = listGameEngines();
      const rawGameEntries = defaultResourcePluginRegistry.queryResources(unified.resources, {
        allTags: ["category:game_tool"],
        onlyEnabled: false,
      });
      for (const selected of selectedOptionIds) {
        const matchedEngine = engines.find(
          (engine) => engine.engineId === selected || engine.toolId === selected,
        );
        if (matchedEngine) {
          if (!matchedEngine.enabled) {
            throw new ResourceDisabledError("gameTools", matchedEngine.toolId);
          }
          continue;
        }
        const rawEntry = rawGameEntries.find(
          (item) => item.entry.id === selected || item.entry.config.engineId === selected,
        );
        if (rawEntry && !rawEntry.effectivelyEnabled) {
          throw new ResourceDisabledError("gameTools", rawEntry.entry.id);
        }
        throw new Error(`Game engine '${selected}' is not registered or enabled in gameTools`);
      }
      return;
    }

    if (effectiveQuery) {
      const allMatched = defaultResourcePluginRegistry.queryResources(unified.resources, {
        ...effectiveQuery,
        onlyEnabled: false,
      });
      const modelingModules = poolKey === "modelingTools" ? modelingProviderRegistry.list() : [];
      for (const selected of selectedOptionIds) {
        if (poolKey === "videoProviders" && selected === "code_motion") continue;
        if (poolKey === "audioTools" && toolCategory === "tts" && selected === "deterministic") {
          continue;
        }
        let targetId = selected;
        if (poolKey === "imageProviders" && selected === "openai-compatible-image") {
          targetId = "codex-image";
        } else if (poolKey === "modelingTools") {
          const mod = modelingModules.find(
            (entry) => entry.providerId === selected || entry.toolId === selected,
          );
          if (mod && !mod.toolId) continue;
          if (mod?.toolId) targetId = mod.toolId;
        } else if (poolKey === "audioTools" && toolCategory === "tts") {
          const mod = ttsProviderRegistry.get(selected);
          if (mod?.toolId) targetId = mod.toolId;
        }
        const found = allMatched.find(
          (item) => item.entry.id === selected || item.entry.id === targetId,
        );
        if (!found) {
          throw new Error(
            poolKey
              ? `Resource '${selected}' is not registered in ${poolKey}`
              : `Resource '${selected}' does not match gate tagQuery`,
          );
        }
        if (!found.effectivelyEnabled) {
          throw new ResourceDisabledError(
            poolKey ?? "resources",
            found.entry.id,
            found.disabledReason,
          );
        }
      }
      return;
    }
  };

  const initialConfig = readConfig();
  const initialUnified = pluginRegistryToUnifiedResources(initialConfig);
  const isUnifiedResourceEnabled = (
    entries: ReturnType<typeof pluginRegistryToUnifiedResources>["resources"],
    resourceId: string,
    fallbackEnabled: boolean,
    requiredTags?: readonly (
      | "category:image_provider"
      | "category:video_provider"
      | "category:audio_tool"
      | "category:modeling_tool"
    )[],
  ): boolean => {
    const entry = entries.find((item) => item.id === resourceId);
    if (!entry) return fallbackEnabled && !isToolDisabled(resourceId);
    return defaultResourcePluginRegistry.evaluateTagEnabledState(entry, entries, requiredTags)
      .enabled;
  };
  const isModelingToolEnabled = (toolId: string): boolean =>
    isUnifiedResourceEnabled(initialUnified.resources, toolId, true, ["category:modeling_tool"]);

  const resolveProviderEnabled: ProviderEnabledResolver = (provider, set) => {
    const unified = pluginRegistryToUnifiedResources(readConfig());
    const entries = unified.resources;
    if (set.workspaceKind === "game") {
      if (options.godotProbeOptions?.godotCommand && !options.getPluginRegistryConfig) {
        return provider.enabled;
      }
      const engine = gameEngineRegistry
        .list()
        .find((entry) => entry.adapterId === provider.adapterId);
      const toolIds = new Set<string>(provider.requiredTools);
      if (engine) toolIds.add(engine.toolId);
      let foundTool = false;
      for (const toolId of toolIds) {
        if (!entries.some((entry) => entry.id === toolId)) continue;
        foundTool = true;
        if (!isUnifiedResourceEnabled(entries, toolId, true)) return false;
      }
      return foundTool || provider.enabled;
    }
    const directToolId =
      set.id === AUDIO_TTS_RESOURCE_SET_ID
        ? (ttsProviderRegistry.get(provider.id)?.toolId ?? provider.requiredTools[0] ?? provider.id)
        : set.workspaceKind === "modeling"
          ? (modelingProviderRegistry.get(provider.id)?.toolId ?? provider.requiredTools[0])
          : set.id === IMAGE_REFERENCE_RESOURCE_SET_ID ||
              set.id === IMAGE_RESOURCE_SET_IDS.generate ||
              set.id === VIDEO_DIFFUSION_RESOURCE_SET_ID
            ? provider.id
            : undefined;
    const requiredTags =
      set.id === IMAGE_REFERENCE_RESOURCE_SET_ID || set.id === IMAGE_RESOURCE_SET_IDS.generate
        ? (["category:image_provider"] as const)
        : set.id === VIDEO_DIFFUSION_RESOURCE_SET_ID
          ? (["category:video_provider"] as const)
          : set.id === AUDIO_TTS_RESOURCE_SET_ID
            ? (["category:audio_tool"] as const)
            : set.workspaceKind === "modeling"
              ? (["category:modeling_tool"] as const)
              : undefined;
    if (directToolId) {
      return entries.some((entry) => entry.id === directToolId)
        ? isUnifiedResourceEnabled(entries, directToolId, provider.enabled, requiredTags)
        : provider.enabled;
    }
    let foundTool = false;
    for (const toolId of provider.requiredTools) {
      if (!entries.some((entry) => entry.id === toolId)) continue;
      foundTool = true;
      if (!isUnifiedResourceEnabled(entries, toolId, true, requiredTags)) return false;
    }
    return foundTool || provider.enabled;
  };

  const runtime = createPlatformRuntime({
    repoRoot,
    dataRoot,
    workspaceHandlers: [
      new ImageDomainWorkspaceHandler(dataRoot, repoRoot),
      new VideoDomainWorkspaceHandler(videoWorkspace, repoRoot),
      new ModelingDomainWorkspaceHandler(dataRoot),
      gameEngineRegistry.createWorkspaceRouter(dataRoot, {
        bypassDisabledCheck: Boolean(options.godotProbeOptions?.godotCommand),
      }),
    ],
    adapters: [
      new ImageDomainAdapter({
        repoRoot,
        dataRoot,
        getPluginRegistryConfig: readConfig,
      }),
      new VideoDomainAdapter({
        repoRoot,
        dataRoot,
        videoWorkspace,
        renderer,
        qcVerifier,
        getPluginRegistryConfig: readConfig,
        ttsProviderRegistry,
        imageProviderRegistry,
      }),
      new VideoDiffusionDomainAdapter({
        repoRoot,
        dataRoot,
        getPluginRegistryConfig: readConfig,
        providerRegistry: videoGenProviderRegistry,
      }),
      new ModelingDomainAdapter({ repoRoot, dataRoot, providerRegistry: modelingProviderRegistry }),
      ...gameEngineRegistry.listAdapters({
        repoRoot,
        dataRoot,
        godotProbeOptions: options.godotProbeOptions,
      }),
    ],
    daemonScriptPath: path.resolve(repoRoot, "adapters/daemon.ts"),
    pluginsConfigPath: options.pluginsConfigPath,
    resourceSets: [
      ...imageResourceSets(initialConfig),
      ...modelingResourceSets(
        modelingProviderRegistry.toGenerateResourceSet({ isEnabled: isModelingToolEnabled }),
      ),
      ...videoResourceSets(),
      ...projectedMultiProviderResourceSets(
        initialConfig,
        ttsProviderRegistry,
        imageProviderRegistry,
      ),
      videoDiffusionResourceSet(initialConfig),
      ...gameEngineRegistry.listResourceSets(),
    ],
    resolveProviderEnabled,
    workflowNodes: options.workflowNodes,
    listGameEngines,
    resolveGateOptions,
    validateGateSelection,
    workerExecutor:
      options.workerExecutor ??
      ((context) => {
        const config = readConfig();
        if (config.workers?.enabled === false) {
          throw new ResourceDisabledError("workers", context.unit.attempt.executorId);
        }
        const execEntry = config.workers?.executors?.[context.unit.attempt.executorId];
        if (execEntry && execEntry.enabled === false) {
          throw new ResourceDisabledError("workers.executors", context.unit.attempt.executorId);
        }
        return createCliWorkerExecutor({
          store: runtimeRef!.store,
          resolveCommand: options.resolveWorkerCommand,
        })(context);
      }),
    resolveWorkerCommand: options.resolveWorkerCommand,
    executorLimits: options.executorLimits,
    ownerId: options.ownerId,
  });
  runtimeRef = runtime;
  seedBuiltInPlanTemplates(runtime.store);
  return runtime;
}
