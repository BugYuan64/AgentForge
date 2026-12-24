import {
  isToolDisabled,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../platform/config/runtimeContext.js";
import type { ResourceProvider, ResourceSet } from "../../../../platform/contracts/index.js";
import {
  buildResourceProviderFromMeta,
  buildResourceSetFromProviders,
} from "../../../../platform/plugins/capabilityProvider.js";
import {
  CliTtsProvider,
  DeterministicTtsProvider,
  EdgeTtsProvider,
  OpenAiCompatibleTtsProvider,
  type TtsProvider,
} from "./audio.js";
import {
  findDomainTool,
  type PluginRegistryConfig,
  type ToolchainPlugin,
} from "./contracts/index.js";

export const AUDIO_TTS_RESOURCE_SET_ID = "audio.tts_synthesize" as const;
export const AUDIO_TTS_CAPABILITY = "audio.tts_synthesize" as const;

export interface TtsProviderBuildOptions {
  voice?: string;
  rate?: string;
  pitch?: string;
  speed?: number;
  instructions?: string;
  responseFormat?: "wav" | "mp3" | "opus" | "flac";
  repoRoot?: string;
}

export interface TtsProviderModule {
  readonly id: string;
  readonly toolId: string;
  readonly name: string;
  readonly description: string;
  readonly features: readonly string[];
  readonly estimatedCost: "low" | "medium" | "high";
  readonly priority: number;
  matchesSlot?(slot: ToolchainPlugin): boolean;
  createProvider(slot: ToolchainPlugin | undefined, options?: TtsProviderBuildOptions): TtsProvider;
}

export const edgeTtsModule: TtsProviderModule = {
  id: "edge-tts",
  toolId: "edge-tts",
  name: "Edge TTS",
  description: "Multilingual neural narration using the Edge TTS CLI.",
  features: ["tts", "neural", "multilingual", "cli"],
  priority: 110,
  estimatedCost: "low",
  createProvider: (slot, options) =>
    new EdgeTtsProvider({
      command: slot?.command,
      defaultVoice: options?.voice ?? slot?.defaultVoice,
      defaultRate: options?.rate,
      defaultPitch: options?.pitch,
    }),
};

function unsupportedProvider(toolId: string): Error {
  return new Error(
    `Unsupported or unconfigured TTS provider '${toolId}'. Configure an enabled category='tts' tool slot in audioTools.`,
  );
}

function createCliProvider(slot: ToolchainPlugin, options?: TtsProviderBuildOptions): TtsProvider {
  if (!slot.command?.trim()) throw unsupportedProvider(slot.id);
  const cliOptions = {
    name: slot.id,
    command: slot.command,
    args: slot.args,
    defaultVoice: options?.voice ?? slot.defaultVoice,
    repoRoot: options?.repoRoot,
  };
  return new CliTtsProvider(cliOptions);
}

export const kokoroLocalTtsModule: TtsProviderModule = {
  id: "kokoro-local",
  toolId: "kokoro-local",
  name: "Kokoro Local",
  description: "Offline neural narration with native caption timings using the Kokoro CLI.",
  features: ["tts", "offline", "local", "neural", "captions"],
  priority: 120,
  estimatedCost: "low",
  createProvider(slot, options) {
    if (!slot) throw unsupportedProvider("kokoro-local");
    return createCliProvider(slot, options);
  },
};

export const openaiTtsModule: TtsProviderModule = {
  id: "openai-tts",
  toolId: "openai-tts",
  name: "OpenAI-compatible TTS",
  description: "Cloud narration using an OpenAI-compatible speech endpoint.",
  features: ["tts", "cloud", "http", "instructions"],
  priority: 100,
  estimatedCost: "medium",
  matchesSlot: (slot) => slot.category === "tts" && Boolean(slot.baseUrlEnv || slot.apiKeyEnv),
  createProvider: (slot, options) =>
    new OpenAiCompatibleTtsProvider({
      apiBaseUrl: slot?.baseUrlEnv ? process.env[slot.baseUrlEnv] : undefined,
      apiKey: slot?.apiKeyEnv ? process.env[slot.apiKeyEnv] : undefined,
      model: slot?.modelEnv ? process.env[slot.modelEnv] : undefined,
      responseFormat: options?.responseFormat ?? slot?.responseFormat,
      supportsInstructions: slot?.supportsInstructions,
    }),
};

export class TtsProviderRegistry {
  private readonly modules = new Map<string, TtsProviderModule>();

  register(module: TtsProviderModule): TtsProviderModule {
    if (this.modules.has(module.id)) {
      throw new Error(`Duplicate TTS provider id '${module.id}'.`);
    }
    this.modules.set(module.id, module);
    return module;
  }

  get(id: string): TtsProviderModule | undefined {
    return this.modules.get(id);
  }

  list(): TtsProviderModule[] {
    return [...this.modules.values()];
  }

  listEnabledSlots(config: PluginRegistryConfig): ToolchainPlugin[] {
    return config.audioTools.filter(
      (slot) => slot.category === "tts" && slot.enabled && !isToolDisabled(slot.id),
    );
  }

  listDisabledSlots(config: PluginRegistryConfig): ToolchainPlugin[] {
    return config.audioTools.filter(
      (slot) => slot.category === "tts" && (!slot.enabled || isToolDisabled(slot.id)),
    );
  }

  resolveProvider(
    config: PluginRegistryConfig,
    requestedToolId?: string,
    options?: TtsProviderBuildOptions,
  ): TtsProvider {
    if (requestedToolId === "deterministic") return new DeterministicTtsProvider();
    const disabledCandidates = this.listDisabledSlots(config).map((slot) => ({
      category: "audioTools",
      id: slot.id,
      reason: "Disabled in plugin registry (enabled=false).",
    }));
    if (requestedToolId !== undefined) {
      const slot = findDomainTool(config, requestedToolId)?.tool;
      if ((slot && !slot.enabled) || isToolDisabled(requestedToolId)) {
        throw new ResourceDisabledError(
          "audioTools",
          requestedToolId,
          undefined,
          disabledCandidates.filter((c) => c.id !== requestedToolId),
        );
      }
      const module =
        this.get(requestedToolId) ?? (slot && this.list().find((m) => m.matchesSlot?.(slot)));
      if (module) return module.createProvider(slot, options);
      if (slot?.category === "tts") return createCliProvider(slot, options);
      throw unsupportedProvider(requestedToolId);
    }

    const slots = this.listEnabledSlots(config);
    for (const module of this.list().sort((a, b) => b.priority - a.priority)) {
      const slot =
        slots.find((s) => s.id === module.toolId) ??
        slots.find((s) => !this.get(s.id) && module.matchesSlot?.(s));
      if (slot) return module.createProvider(slot, options);
    }
    const cliSlot = slots.find((slot) => slot.command?.trim());
    if (cliSlot) return createCliProvider(cliSlot, options);
    throw new ResourceFallbackExhaustedError("audioTools", [], disabledCandidates);
  }

  toResourceSet(config?: PluginRegistryConfig): ResourceSet {
    const modules = this.list();
    const slots = new Map(
      config?.audioTools.filter((slot) => slot.category === "tts").map((slot) => [slot.id, slot]),
    );
    const entries: Omit<TtsProviderModule, "createProvider" | "matchesSlot">[] = [...modules];
    for (const slot of slots.values()) {
      if (this.get(slot.id) || modules.some((module) => module.toolId === slot.id)) continue;
      const match = modules.find((module) => module.matchesSlot?.(slot));
      entries.push({
        id: slot.id,
        toolId: slot.id,
        name: slot.name,
        description: slot.purpose ?? match?.description ?? "Custom CLI narration provider.",
        features: match?.features ?? ["tts", "cli"],
        priority: match?.priority ?? 90,
        estimatedCost: match?.estimatedCost ?? "low",
      });
    }
    const providers: ResourceProvider[] = entries.map((module) =>
      buildResourceProviderFromMeta(
        {
          id: module.id,
          domain: "media",
          pool: "audioTools",
          resourceSetId: AUDIO_TTS_RESOURCE_SET_ID,
          adapterId: "video",
          name: module.name,
          description: module.description,
          features: module.features,
          outputKinds: ["audio_wav", "captions"],
          requiredTools: [module.toolId],
          priority: module.priority,
          estimatedCost: module.estimatedCost,
          toolId: module.toolId,
        },
        !config || (slots.get(module.toolId)?.enabled ?? true),
      ),
    );
    return buildResourceSetFromProviders({
      id: AUDIO_TTS_RESOURCE_SET_ID,
      name: "TTS narration synthesis",
      description: "Independent TTS narration providers from audioTools.",
      capability: AUDIO_TTS_CAPABILITY,
      workspaceKind: "video",
      providers,
    });
  }
}

export function createDefaultTtsProviderRegistry(): TtsProviderRegistry {
  const registry = new TtsProviderRegistry();
  registry.register(edgeTtsModule);
  registry.register(kokoroLocalTtsModule);
  registry.register(openaiTtsModule);
  return registry;
}

export const defaultTtsProviderRegistry: TtsProviderRegistry = createDefaultTtsProviderRegistry();
