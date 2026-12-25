import { isToolDisabled, ResourceDisabledError } from "../config/runtimeContext.js";
import { registerAdaptedToolId } from "../contracts/pluginRegistry.js";
import type {
  ToolInvokeRequest,
  ToolInvokeResult,
  ToolProbeContext,
  ToolProbeReport,
} from "../plugins/toolDriver.js";
import {
  type DomainResourceSubscription,
  RESOURCE_CATEGORY_TAGS,
  type ResourceAdapterPlugin,
  type ResourcePoolEntry,
  type ResourceTag,
  type ResourceTagQuery,
} from "./contracts.js";

const DEFAULT_ALLOWED_INSTANCE_TAG_PREFIXES = ["domain:", "capability:", "governance:"] as const;

export interface ResolvedResourceEntry {
  entry: ResourcePoolEntry;
  effectiveTags: ResourceTag[];
  effectivelyEnabled: boolean;
  disabledReason?: string;
  adapter?: ResourceAdapterPlugin;
}

function dedupeTags(tags: readonly ResourceTag[]): ResourceTag[] {
  return [...new Set(tags)];
}

export class ResourcePluginRegistry {
  private readonly adapters = new Map<string, ResourceAdapterPlugin>();

  register(
    adapter: ResourceAdapterPlugin,
    options: { replace?: boolean } = {},
  ): ResourceAdapterPlugin {
    if (!options.replace && this.adapters.has(adapter.adapterId)) {
      throw new Error(`Duplicate resource adapter '${adapter.adapterId}'.`);
    }
    this.adapters.set(adapter.adapterId, adapter);
    registerAdaptedToolId(adapter.adapterId);
    return adapter;
  }

  get(adapterId: string): ResourceAdapterPlugin | undefined {
    return this.adapters.get(adapterId);
  }

  has(adapterId: string): boolean {
    return this.adapters.has(adapterId);
  }

  list(): ResourceAdapterPlugin[] {
    return [...this.adapters.values()];
  }

  /**
   * Dual-source authoritative tag merge:
   * - When the adapter plugin is registered, `adapter.canonicalTags` are authoritative and
   *   cannot be removed by JSON; JSON instance tags are appended only when their namespace
   *   prefix is permitted by `adapter.allowedInstanceTagPrefixes`.
   * - During cold-start (before optional adapter modules load), persisted `entry.tags` act
   *   as a zero-import discovery index.
   */
  resolveEffectiveTags(entry: ResourcePoolEntry): ResourceTag[] {
    const adapter = this.adapters.get(entry.adapterId);
    if (!adapter) {
      return dedupeTags(entry.tags);
    }
    const allowedPrefixes =
      adapter.allowedInstanceTagPrefixes ?? DEFAULT_ALLOWED_INSTANCE_TAG_PREFIXES;
    const allowedInstanceTags = entry.tags.filter((tag) =>
      allowedPrefixes.some((prefix) => tag.startsWith(prefix)),
    );
    return dedupeTags([...adapter.canonicalTags, ...allowedInstanceTags]);
  }

  evaluateEnabledState(
    entry: ResourcePoolEntry,
    allEntries: readonly ResourcePoolEntry[],
  ): { enabled: boolean; reason?: string } {
    if (!entry.enabled || isToolDisabled(entry.id)) {
      return { enabled: false, reason: `Resource '${entry.id}' is disabled (enabled=false).` };
    }
    const visited = new Set<string>([entry.id]);
    let currentParentId = entry.parentResourceId;
    while (currentParentId) {
      if (visited.has(currentParentId)) {
        return {
          enabled: false,
          reason: `Cyclic parentResourceId chain detected at '${currentParentId}'.`,
        };
      }
      visited.add(currentParentId);
      const parent = allEntries.find((item) => item.id === currentParentId);
      if (parent && (!parent.enabled || isToolDisabled(parent.id))) {
        return {
          enabled: false,
          reason: `Parent resource '${parent.id}' is disabled (enabled=false).`,
        };
      }
      if (!parent && isToolDisabled(currentParentId)) {
        return {
          enabled: false,
          reason: `Parent resource '${currentParentId}' is disabled (enabled=false).`,
        };
      }
      currentParentId = parent?.parentResourceId;
    }
    return { enabled: true };
  }

  matchesTagQuery(
    entry: ResourcePoolEntry,
    query: ResourceTagQuery,
    allEntries: readonly ResourcePoolEntry[] = [entry],
  ): boolean {
    if (query.onlyEnabled) {
      if (!this.evaluateEnabledState(entry, allEntries).enabled) return false;
    }
    if (query.adapterIds?.length && !query.adapterIds.includes(entry.adapterId)) {
      return false;
    }
    const tags = new Set(this.resolveEffectiveTags(entry));
    if (query.allTags?.length && !query.allTags.every((tag) => tags.has(tag))) {
      return false;
    }
    if (query.anyTags?.length && !query.anyTags.some((tag) => tags.has(tag))) {
      return false;
    }
    if (query.noneTags?.length && query.noneTags.some((tag) => tags.has(tag))) {
      return false;
    }
    return true;
  }

  queryResources(
    entries: readonly ResourcePoolEntry[],
    query: ResourceTagQuery,
  ): ResolvedResourceEntry[] {
    const out: ResolvedResourceEntry[] = [];
    for (const entry of entries) {
      if (!this.matchesTagQuery(entry, query, entries)) continue;
      const enabledState = this.evaluateEnabledState(entry, entries);
      out.push({
        entry,
        effectiveTags: this.resolveEffectiveTags(entry),
        effectivelyEnabled: enabledState.enabled,
        disabledReason: enabledState.reason,
        adapter: this.adapters.get(entry.adapterId),
      });
    }
    return out;
  }

  resolveDomainResources(
    entries: readonly ResourcePoolEntry[],
    subscription: DomainResourceSubscription,
    options: { onlyEnabled?: boolean } = {},
  ): ResolvedResourceEntry[] {
    const seen = new Set<string>();
    const out: ResolvedResourceEntry[] = [];
    for (const entry of entries) {
      if (seen.has(entry.id)) continue;
      const matched = subscription.selectors.some((selector) =>
        this.matchesTagQuery(
          entry,
          { ...selector, ...(options.onlyEnabled ? { onlyEnabled: true } : {}) },
          entries,
        ),
      );
      if (!matched) continue;
      seen.add(entry.id);
      const enabledState = this.evaluateEnabledState(entry, entries);
      out.push({
        entry,
        effectiveTags: this.resolveEffectiveTags(entry),
        effectivelyEnabled: enabledState.enabled,
        disabledReason: enabledState.reason,
        adapter: this.adapters.get(entry.adapterId),
      });
    }
    return out;
  }

  async probeEntry(
    entry: ResourcePoolEntry,
    allEntries: readonly ResourcePoolEntry[],
    ctx: ToolProbeContext,
  ): Promise<ToolProbeReport> {
    const enabledState = this.evaluateEnabledState(entry, allEntries);
    if (!enabledState.enabled) {
      return {
        toolId: entry.id,
        available: false,
        status: "disabled",
        detail: enabledState.reason ?? `Resource '${entry.id}' is disabled.`,
      };
    }
    const adapter = this.adapters.get(entry.adapterId);
    if (!adapter) {
      return {
        toolId: entry.id,
        available: false,
        status: "unimplemented_slot",
        detail: `No ResourceAdapterPlugin registered for adapter '${entry.adapterId}' (resource '${entry.id}').`,
      };
    }
    return await adapter.probe(entry, ctx);
  }

  async invokeEntry(
    entry: ResourcePoolEntry,
    allEntries: readonly ResourcePoolEntry[],
    req: ToolInvokeRequest,
  ): Promise<ToolInvokeResult> {
    const enabledState = this.evaluateEnabledState(entry, allEntries);
    if (!enabledState.enabled) {
      const categoryTag =
        this.resolveEffectiveTags(entry).find((tag) => tag.startsWith("category:")) ?? "resources";
      throw new ResourceDisabledError(categoryTag, entry.id, enabledState.reason);
    }
    const adapter = this.adapters.get(entry.adapterId);
    if (!adapter?.invoke) {
      return {
        ok: false,
        error: `Resource adapter '${entry.adapterId}' does not implement invoke() for '${entry.id}'.`,
      };
    }
    return await adapter.invoke(entry, req);
  }
}

export function legacyPoolKeyToTagQuery(
  poolKey: string,
  toolCategory?: string,
): ResourceTagQuery | undefined {
  const categoryMap: Record<string, ResourceTag> = {
    imageProviders: RESOURCE_CATEGORY_TAGS.image_provider,
    videoProviders: RESOURCE_CATEGORY_TAGS.video_provider,
    modelingTools: RESOURCE_CATEGORY_TAGS.modeling_tool,
    browserCapture: RESOURCE_CATEGORY_TAGS.browser_capture,
    audioTools: RESOURCE_CATEGORY_TAGS.audio_tool,
    mediaTools: RESOURCE_CATEGORY_TAGS.media_tool,
    gameTools: RESOURCE_CATEGORY_TAGS.game_tool,
    engines: RESOURCE_CATEGORY_TAGS.code_engine,
    assetPacks: RESOURCE_CATEGORY_TAGS.asset_pack,
    executors: RESOURCE_CATEGORY_TAGS.role_executor,
  };
  const categoryTag = categoryMap[poolKey];
  if (!categoryTag) return undefined;

  const allTags: ResourceTag[] = [categoryTag];
  if (toolCategory) {
    const capabilityMap: Record<string, ResourceTag> = {
      tts: "capability:tts",
      asr_captions: "capability:asr",
      audio_synth: "capability:audio_synth",
      modeling_3d: "capability:3d_render",
      browser_runtime: "capability:browser_runtime",
      media_processor: "capability:transcode",
      media_probe: "capability:media_probe",
      game_engine: "capability:godot4",
      game_engine_addon: "capability:godot4_export",
      animation_cli: "capability:manim",
    };
    const capTag = capabilityMap[toolCategory];
    if (capTag) allTags.push(capTag);
  }
  return { allTags };
}

export class DomainSubscriptionRegistry {
  private readonly subscriptions = new Map<string, DomainResourceSubscription>();

  register(
    subscription: DomainResourceSubscription,
    options: { replace?: boolean } = {},
  ): DomainResourceSubscription {
    if (!options.replace && this.subscriptions.has(subscription.domain)) {
      throw new Error(`Duplicate domain resource subscription '${subscription.domain}'.`);
    }
    this.subscriptions.set(subscription.domain, subscription);
    return subscription;
  }

  get(domain: string): DomainResourceSubscription | undefined {
    const exact = this.subscriptions.get(domain);
    if (exact) return exact;
    if (domain === "media") return this.subscriptions.get("video");
    return undefined;
  }

  has(domain: string): boolean {
    return this.get(domain) !== undefined;
  }

  list(): DomainResourceSubscription[] {
    return [...this.subscriptions.values()];
  }
}

export const defaultDomainSubscriptionRegistry = new DomainSubscriptionRegistry();
export const defaultResourcePluginRegistry = new ResourcePluginRegistry();
