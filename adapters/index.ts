import "../platform/drivers/index.js";
import "../domains/media/src/drivers/index.js";
import fs from "node:fs";
import path from "node:path";
import {
  createDefaultGameEngineRegistry,
  type GameEngineRegistry,
  type GodotProbeOptions,
} from "../domains/game/src/index.js";
import {
  defaultImageProviderRegistry,
  type ImageProviderRegistry,
} from "../domains/media/src/image/imageProviderRegistry.js";
import {
  AUDIO_TTS_RESOURCE_SET_ID,
  defaultTtsProviderRegistry,
  type TtsProviderRegistry,
} from "../domains/media/src/shared/ttsRegistry.js";
import type { VideoWorkspace } from "../domains/media/src/shared/workspace.js";
import type { QcVerifier } from "../domains/media/src/video-code/qc.js";
import type { VideoRenderer } from "../domains/media/src/video-code/renderer.js";
import { VideoDomainAdapter } from "../domains/media/src/video-code/videoAdapter.js";
import {
  IMAGE_REFERENCE_RESOURCE_SET_ID,
  projectedMultiProviderResourceSets,
  videoResourceSets,
} from "../domains/media/src/video-code/videoProviders.js";
import { VideoDomainWorkspaceHandler } from "../domains/media/src/video-code/videoWorkspace.js";
import { VideoDiffusionDomainAdapter } from "../domains/media/src/video-diffusion/videoDiffusionAdapter.js";
import {
  VIDEO_DIFFUSION_RESOURCE_SET_ID,
  videoDiffusionResourceSet,
} from "../domains/media/src/video-diffusion/videoGenProviders.js";
import {
  defaultVideoGenProviderRegistry,
  type VideoGenProviderRegistry,
} from "../domains/media/src/video-diffusion/videoGenRegistry.js";
import {
  createDefaultModelingProviderRegistry,
  ModelingDomainAdapter,
  ModelingDomainWorkspaceHandler,
  type ModelingProviderRegistry,
  modelingResourceSets,
} from "../domains/modeling/src/index.js";
import {
  loadRootPluginRegistry,
  mergePluginRegistryConfigs,
  resolveLocalOverridePath,
  validatePluginRegistryConfig,
} from "../platform/config/index.js";
import { isToolDisabled, ResourceDisabledError } from "../platform/config/runtimeContext.js";
import type {
  ControlGateOption,
  GameEngineDescriptor,
  Plan,
  PlanTaskRecord,
  WorkflowNodeDefinition,
} from "../platform/contracts/index.js";
import {
  allImageProviders,
  DOMAIN_TOOL_POOLS,
  type DomainToolPoolKey,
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

export * from "../domains/game/src/index.js";
export * from "../domains/media/src/image/imageProviderRegistry.js";
export * from "../domains/media/src/video-code/videoAdapter.js";
export * from "../domains/media/src/video-code/videoProviders.js";
export * from "../domains/media/src/video-code/videoWorkspace.js";
export * from "../domains/media/src/video-diffusion/videoDiffusionAdapter.js";
export * from "../domains/media/src/video-diffusion/videoGenClient.js";
export * from "../domains/media/src/video-diffusion/videoGenProviders.js";
export * from "../domains/media/src/video-diffusion/videoGenRegistry.js";
export * from "../domains/modeling/src/index.js";

function readPluginConfigReadOnly(repoRoot: string): PluginRegistryConfig {
  const basePath = path.join(repoRoot, "agentforge.plugins.json");
  if (fs.existsSync(basePath)) {
    return loadRootPluginRegistry(repoRoot, {
      configPath: basePath,
      hydrateContext: false,
    }).config;
  }
  const localPath = resolveLocalOverridePath(basePath);
  const base = PluginRegistryConfigSchema.parse({ schemaVersion: 3, mode: "headless_pluggable" });
  if (fs.existsSync(localPath)) {
    const raw = JSON.parse(fs.readFileSync(localPath, "utf8").replace(/^\uFEFF/, ""));
    return mergePluginRegistryConfigs(base, raw);
  }
  return validatePluginRegistryConfig(base);
}

function isDomainToolPoolKey(key: string): key is DomainToolPoolKey {
  return (DOMAIN_TOOL_POOLS as readonly string[]).includes(key);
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
      : readPluginConfigReadOnly(repoRoot);

  let runtimeRef: PlatformRuntime | undefined;

  const listGameEngines = (): GameEngineDescriptor[] => {
    const probes = runtimeRef ? runtimeRef.adapters.probeAll() : [];
    const descriptors = gameEngineRegistry.describeEngines(probes);
    if (!options.getPluginRegistryConfig) return descriptors;
    const config = options.getPluginRegistryConfig();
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

    if (optionSource !== "resource_pool" || !poolKey) {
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
    if (poolKey === "imageProviders") {
      return allImageProviders(config)
        .filter((provider) => provider.enabled)
        .map((provider, index) => ({
          id: provider.id,
          label: provider.name,
          description: provider.notes || undefined,
          poolKey: "imageProviders",
          resourceId: provider.id,
          providerId: provider.id,
          recommended: provider.isDefault || index === 0,
        }));
    }

    if (poolKey === "videoProviders") {
      const enabled = config.videoProviders
        .filter((provider) => provider.enabled && !isToolDisabled(provider.id))
        .map((provider, index) => ({
          id: provider.id,
          label: provider.name,
          description: provider.notes || undefined,
          poolKey: "videoProviders",
          resourceId: provider.id,
          providerId: provider.id,
          recommended: provider.isDefault || index === 0,
        }));
      if (enabled.length > 0) return enabled;
      return [
        {
          id: "plate_animated",
          label: "Fallback to code-animated plates (plate_animated)",
          description:
            "All diffusion videoProviders are disabled; route approved scene plates to code animation.",
          poolKey: "videoProviders",
          recommended: true,
        },
      ];
    }

    if (poolKey === "promptPacks") {
      const enabledPacks = config.promptPacks
        .filter((pack) => pack.enabled && !isToolDisabled(pack.id))
        .map((pack) => ({
          id: pack.id,
          label: pack.name,
          description: pack.notes || undefined,
          poolKey: "promptPacks",
          resourceId: pack.id,
          recommended: false,
        }));
      return [
        {
          id: "neutral",
          label: "Keep the neutral style baseline",
          description: "Style-neutral methodology enrichment without a preset style pack.",
          poolKey: "promptPacks",
          recommended: true,
        },
        ...enabledPacks,
      ];
    }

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

    if (isDomainToolPoolKey(poolKey)) {
      return config[poolKey]
        .filter(
          (tool) =>
            tool.enabled &&
            !isToolDisabled(tool.id) &&
            (!toolCategory || tool.category === toolCategory),
        )
        .map((tool, index) => ({
          id: tool.id,
          label: tool.name,
          description: tool.notes || undefined,
          poolKey,
          resourceId: tool.id,
          recommended: index === 0,
        }));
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

    if (optionSource !== "resource_pool" || !poolKey) return;

    if (poolKey === "gameTools") {
      const engines = listGameEngines();
      const config = options.getPluginRegistryConfig
        ? options.getPluginRegistryConfig()
        : undefined;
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
        const rawTool = config?.gameTools.find(
          (tool) => tool.id === selected || tool.engineId === selected,
        );
        if (rawTool && !rawTool.enabled) {
          throw new ResourceDisabledError("gameTools", rawTool.id);
        }
        throw new Error(`Game engine '${selected}' is not registered or enabled in gameTools`);
      }
      return;
    }

    const config = readConfig();
    if (poolKey === "imageProviders") {
      const providers = allImageProviders(config);
      for (const selected of selectedOptionIds) {
        const canonical = selected === "openai-compatible-image" ? "codex-image" : selected;
        const provider = providers.find((item) => item.id === selected || item.id === canonical);
        if (provider && !provider.enabled) {
          throw new ResourceDisabledError("imageProviders", provider.id);
        }
        if (!provider) {
          throw new Error(`Image provider '${selected}' is not registered in imageProviders`);
        }
      }
      return;
    }

    if (poolKey === "videoProviders") {
      for (const selected of selectedOptionIds) {
        if (selected === "plate_animated") continue;
        const provider = config.videoProviders.find((item) => item.id === selected);
        if ((provider && !provider.enabled) || isToolDisabled(selected)) {
          throw new ResourceDisabledError("videoProviders", selected);
        }
        if (!provider) {
          throw new Error(`Video provider '${selected}' is not registered in videoProviders`);
        }
      }
      return;
    }

    if (poolKey === "promptPacks") {
      for (const selected of selectedOptionIds) {
        if (selected === "neutral" || selected === "user-supplied") continue;
        const pack = config.promptPacks.find((item) => item.id === selected);
        if ((pack && !pack.enabled) || isToolDisabled(selected)) {
          throw new ResourceDisabledError("promptPacks", selected);
        }
        if (!pack) {
          throw new Error(`Prompt pack '${selected}' is not registered in promptPacks`);
        }
      }
      return;
    }

    if (poolKey === "modelingTools") {
      const modules = modelingProviderRegistry.list();
      for (const selected of selectedOptionIds) {
        const mod = modules.find(
          (entry) => entry.providerId === selected || entry.toolId === selected,
        );
        if (mod && !mod.toolId) continue;
        const toolId = mod?.toolId ?? selected;
        const tool = config.modelingTools.find((item) => item.id === toolId);
        if ((tool && !tool.enabled) || isToolDisabled(toolId)) {
          throw new ResourceDisabledError("modelingTools", toolId);
        }
        if (!tool && !mod) {
          throw new Error(`Modeling provider '${selected}' is not registered in modelingTools`);
        }
      }
      return;
    }

    if (
      poolKey === "audioTools" &&
      (gate?.toolCategory ?? node?.controlGate?.toolCategory) === "tts"
    ) {
      for (const selected of selectedOptionIds) {
        if (selected === "deterministic") continue;
        const mod = ttsProviderRegistry.get(selected);
        const toolId = mod?.toolId ?? selected;
        const tool = config.audioTools.find((item) => item.id === toolId);
        if ((tool && !tool.enabled) || isToolDisabled(toolId)) {
          throw new ResourceDisabledError("audioTools", toolId);
        }
        if (!tool && !mod) {
          throw new Error(`TTS provider '${selected}' is not registered in audioTools`);
        }
      }
      return;
    }

    if (isDomainToolPoolKey(poolKey)) {
      for (const selected of selectedOptionIds) {
        const tool = config[poolKey].find((item) => item.id === selected);
        if ((tool && !tool.enabled) || isToolDisabled(selected)) {
          throw new ResourceDisabledError(poolKey, selected);
        }
        if (!tool) {
          throw new Error(`Tool '${selected}' is not registered in ${poolKey}`);
        }
      }
    }
  };

  const initialConfig = readConfig();
  const isModelingToolEnabled = (toolId: string): boolean => {
    const slot = initialConfig.modelingTools.find((tool) => tool.id === toolId);
    return (slot ? slot.enabled : true) && !isToolDisabled(toolId);
  };

  const isSlotEnabled = (
    items: ReadonlyArray<{ id: string; enabled: boolean }>,
    id: string,
    fallbackEnabled: boolean,
  ): boolean => {
    const slot = items.find((item) => item.id === id);
    return (slot ? slot.enabled : fallbackEnabled) && !isToolDisabled(id);
  };

  const resolveProviderEnabled: ProviderEnabledResolver = (provider, set) => {
    const config = readConfig();
    if (set.id === IMAGE_REFERENCE_RESOURCE_SET_ID) {
      return isSlotEnabled(allImageProviders(config), provider.id, provider.enabled);
    }
    if (set.id === VIDEO_DIFFUSION_RESOURCE_SET_ID) {
      return isSlotEnabled(config.videoProviders, provider.id, provider.enabled);
    }
    if (set.id === AUDIO_TTS_RESOURCE_SET_ID) {
      const toolId =
        ttsProviderRegistry.get(provider.id)?.toolId ?? provider.requiredTools[0] ?? provider.id;
      return isSlotEnabled(config.audioTools, toolId, provider.enabled);
    }
    if (set.workspaceKind === "modeling") {
      const toolId = modelingProviderRegistry.get(provider.id)?.toolId ?? provider.requiredTools[0];
      return toolId
        ? isSlotEnabled(config.modelingTools, toolId, provider.enabled)
        : provider.enabled;
    }
    if (set.workspaceKind === "game") {
      if (options.godotProbeOptions?.godotCommand && !options.getPluginRegistryConfig) {
        return provider.enabled;
      }
      const engine = gameEngineRegistry
        .list()
        .find((entry) => entry.adapterId === provider.adapterId);
      const toolIds = new Set<string>(provider.requiredTools);
      if (engine) toolIds.add(engine.toolId);
      for (const toolId of toolIds) {
        if (!isSlotEnabled(config.gameTools, toolId, true)) return false;
      }
      return provider.enabled;
    }
    return provider.enabled;
  };

  const runtime = createPlatformRuntime({
    repoRoot,
    dataRoot,
    workspaceHandlers: [
      new VideoDomainWorkspaceHandler(videoWorkspace, repoRoot),
      new ModelingDomainWorkspaceHandler(dataRoot),
      gameEngineRegistry.createWorkspaceRouter(dataRoot, {
        bypassDisabledCheck: Boolean(options.godotProbeOptions?.godotCommand),
      }),
    ],
    adapters: [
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
    resourceSets: [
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
