import fs from "node:fs";
import path from "node:path";
import { isToolDisabled, ResourceDisabledError } from "../platform/config/runtimeContext.js";
import type {
  ControlGateOption,
  GameEngineDescriptor,
  Plan,
  PlanTaskRecord,
  WorkflowNodeDefinition,
} from "../platform/contracts/index.js";
import {
  type CliWorkerCommandResolver,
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
  allImageProviders,
  DOMAIN_TOOL_POOLS,
  type DomainToolPoolKey,
  type PluginRegistryConfig,
} from "../video/contracts/index.js";
import {
  buildDefaultPluginRegistry,
  mergePluginRegistryConfigs,
  resolveLocalOverridePath,
  validatePluginRegistryConfig,
} from "../video/core/pluginRegistry.js";
import type { QcVerifier } from "../video/core/qc.js";
import type { VideoRenderer } from "../video/core/renderer.js";
import {
  AUDIO_TTS_RESOURCE_SET_ID,
  defaultTtsProviderRegistry,
  type TtsProviderRegistry,
} from "../video/core/ttsRegistry.js";
import type { VideoWorkspace } from "../video/core/workspace.js";
import { createDefaultGameEngineRegistry, type GameEngineRegistry } from "./game/engineRegistry.js";
import type { GodotProbeOptions } from "./game/gameAdapter.js";
import { ModelingDomainAdapter } from "./modeling/modelingAdapter.js";
import { modelingResourceSets } from "./modeling/modelingProviders.js";
import { ModelingDomainWorkspaceHandler } from "./modeling/modelingWorkspace.js";
import {
  createDefaultModelingProviderRegistry,
  type ModelingProviderRegistry,
} from "./modeling/providerRegistry.js";
import { VideoDomainAdapter } from "./video/videoAdapter.js";
import {
  IMAGE_REFERENCE_RESOURCE_SET_ID,
  projectedMultiProviderResourceSets,
  videoResourceSets,
} from "./video/videoProviders.js";
import { VideoDomainWorkspaceHandler } from "./video/videoWorkspace.js";

export * from "./game/engineRegistry.js";
export * from "./game/gameAdapter.js";
export * from "./game/gameProviders.js";
export { GameDomainWorkspaceHandler, GodotWorkspaceDriver } from "./game/gameWorkspace.js";
export * from "./modeling/modelingAdapter.js";
export * from "./modeling/modelingProviders.js";
export * from "./modeling/modelingWorkspace.js";
export * from "./modeling/providerRegistry.js";
export * from "./video/videoAdapter.js";
export * from "./video/videoProviders.js";
export * from "./video/videoWorkspace.js";

function readPluginConfigReadOnly(repoRoot: string): PluginRegistryConfig {
  const basePath = path.join(repoRoot, "videocreator.plugins.json");
  const localPath = resolveLocalOverridePath(basePath);
  const readJson = (file: string): unknown =>
    JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  let config = fs.existsSync(basePath)
    ? validatePluginRegistryConfig(readJson(basePath))
    : buildDefaultPluginRegistry(repoRoot);
  if (fs.existsSync(localPath)) {
    config = mergePluginRegistryConfigs(config, readJson(localPath));
  }
  return config;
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
  ttsProviderRegistry?: TtsProviderRegistry;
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
  const ttsProviderRegistry = options.ttsProviderRegistry ?? defaultTtsProviderRegistry;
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
    _plan: Plan,
  ): ControlGateOption[] => {
    const gate = task.controlGate;
    const optionSource = gate?.optionSource ?? node?.controlGate?.optionSource;
    const poolKey = gate?.poolKey ?? node?.controlGate?.poolKey;
    const toolCategory = gate?.toolCategory ?? node?.controlGate?.toolCategory;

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

  const resolveProviderEnabled: ProviderEnabledResolver = (provider, set) => {
    const config = readConfig();
    if (set.id === IMAGE_REFERENCE_RESOURCE_SET_ID) {
      const entry = allImageProviders(config).find((item) => item.id === provider.id);
      return (entry ? entry.enabled : provider.enabled) && !isToolDisabled(provider.id);
    }
    if (set.id === AUDIO_TTS_RESOURCE_SET_ID) {
      const mod = ttsProviderRegistry.get(provider.id);
      const toolId = mod?.toolId ?? provider.requiredTools[0] ?? provider.id;
      const slot = config.audioTools.find((item) => item.id === toolId);
      return (slot ? slot.enabled : provider.enabled) && !isToolDisabled(toolId);
    }
    if (set.workspaceKind === "modeling") {
      const mod = modelingProviderRegistry.get(provider.id);
      const toolId = mod?.toolId ?? provider.requiredTools[0];
      if (!toolId) return provider.enabled;
      const slot = config.modelingTools.find((item) => item.id === toolId);
      return (slot ? slot.enabled : provider.enabled) && !isToolDisabled(toolId);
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
        if (isToolDisabled(toolId)) return false;
        const slot = config.gameTools.find((item) => item.id === toolId);
        if (slot && !slot.enabled) return false;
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
      new VideoDomainAdapter({ repoRoot, dataRoot, videoWorkspace, renderer, qcVerifier }),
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
      ...projectedMultiProviderResourceSets(initialConfig, ttsProviderRegistry),
      ...gameEngineRegistry.listResourceSets(),
    ],
    resolveProviderEnabled,
    workflowNodes: options.workflowNodes,
    listGameEngines,
    resolveGateOptions,
    validateGateSelection,
    workerExecutor: options.workerExecutor,
    resolveWorkerCommand: options.resolveWorkerCommand,
    executorLimits: options.executorLimits,
    ownerId: options.ownerId,
  });
  runtimeRef = runtime;
  seedBuiltInPlanTemplates(runtime.store);
  return runtime;
}
