import { isToolDisabled } from "../config/runtimeContext.js";
import type { ResourceProvider, ResourceSet } from "../contracts/index.js";
import type { ResourcePoolKey } from "../contracts/pluginRegistry.js";

export type CapabilityProviderCost = "low" | "medium" | "high";

export interface CapabilityProviderMeta {
  readonly id: string;
  readonly domain: "image" | "video" | "media" | "modeling" | "game";
  readonly pool: ResourcePoolKey;
  readonly resourceSetId: string;
  readonly adapterId: string;
  readonly name: string;
  readonly description: string;
  readonly features: readonly string[];
  readonly outputKinds: readonly string[];
  readonly requiredTools: readonly string[];
  readonly optionalTools?: readonly string[];
  readonly priority: number;
  readonly estimatedCost: CapabilityProviderCost;
  readonly toolId?: string;
  readonly notes?: string;
}

export interface CapabilityProviderProbeResult {
  providerId: string;
  available: boolean;
  status: "ready" | "degraded" | "blocked" | "disabled";
  resolvedCommand?: string;
  detail: string;
  missingTools?: string[];
}

export interface CapabilityProviderPlugin<TConfig = unknown> {
  readonly meta: CapabilityProviderMeta;
  isEnabled?(config?: TConfig): boolean;
  probe?(config?: TConfig, env?: NodeJS.ProcessEnv): CapabilityProviderProbeResult;
}

export function buildResourceProviderFromMeta(
  meta: CapabilityProviderMeta,
  enabled: boolean,
): ResourceProvider {
  return {
    id: meta.id,
    resourceSetId: meta.resourceSetId,
    name: meta.name,
    description: meta.description,
    kind: "adapter",
    adapterId: meta.adapterId,
    features: [...meta.features],
    outputKinds: [...meta.outputKinds],
    requiredTools: [...meta.requiredTools],
    optionalTools: [...(meta.optionalTools ?? [])],
    priority: meta.priority,
    estimatedCost: meta.estimatedCost,
    enabled: enabled && !isToolDisabled(meta.toolId ?? meta.id),
    notes: (meta.notes ?? "").slice(0, 300),
  };
}

export function buildResourceSetFromProviders(options: {
  id: string;
  name: string;
  description: string;
  capability: string;
  workspaceKind: ResourceSet["workspaceKind"];
  providers: ResourceProvider[];
}): ResourceSet {
  return {
    id: options.id,
    name: options.name,
    description: options.description,
    capability: options.capability,
    workspaceKind: options.workspaceKind,
    providers: options.providers,
  };
}

export class CapabilityProviderRegistry<
  TPlugin extends CapabilityProviderPlugin<TConfig>,
  TConfig = unknown,
> {
  private readonly plugins = new Map<string, TPlugin>();

  register(plugin: TPlugin, options: { replace?: boolean } = {}): TPlugin {
    if (!options.replace && this.plugins.has(plugin.meta.id)) {
      throw new Error(`Duplicate capability provider '${plugin.meta.id}'.`);
    }
    this.plugins.set(plugin.meta.id, plugin);
    return plugin;
  }

  get(id: string): TPlugin | undefined {
    return this.plugins.get(id);
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  list(): TPlugin[] {
    return [...this.plugins.values()];
  }

  listMeta(): CapabilityProviderMeta[] {
    return this.list().map((plugin) => plugin.meta);
  }

  toResourceProviders(
    config?: TConfig,
    isEnabledOverride?: (plugin: TPlugin) => boolean,
  ): ResourceProvider[] {
    return this.list().map((plugin) => {
      const enabled = isEnabledOverride
        ? isEnabledOverride(plugin)
        : (plugin.isEnabled?.(config) ?? true);
      return buildResourceProviderFromMeta(plugin.meta, enabled);
    });
  }
}
