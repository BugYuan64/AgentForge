import { isDeepStrictEqual } from "node:util";
import type { PlatformConfigContext } from "../config/runtimeContext.js";
import {
  type AssetPackPlugin,
  AssetPackPluginSchema,
  allImageProviders,
  type DiffusionProviderPlugin,
  DiffusionProviderPluginSchema,
  type EngineLibraryPlugin,
  EngineLibraryPluginSchema,
  type PendingEnableApproval,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  type RegistryExecutorDefinition,
  RegistryExecutorDefinitionSchema,
  type SkillPlugin,
  type ToolchainPlugin,
  ToolchainPluginSchema,
  type VideoProviderPlugin,
  VideoProviderPluginSchema,
} from "../contracts/pluginRegistry.js";
import {
  type ComputeBackendDefinition,
  ComputeBackendDefinitionSchema,
  RESOURCE_CATEGORY_TAGS,
  type ResourceBinding,
  type ResourcePoolEntry,
  ResourcePoolEntrySchema,
  type ResourceTag,
  type UnifiedResourceRegistryFile,
  UnifiedResourceRegistryFileSchema,
} from "./contracts.js";
import {
  defaultResourcePluginRegistry,
  type ResourcePluginRegistry,
  resolveDisabledTags,
} from "./registry.js";

const LEGACY_ROLE_EXECUTOR_TAG = "category:role_executor" as const;

function dedupeTags(tags: readonly ResourceTag[]): ResourceTag[] {
  return [...new Set(tags)];
}

function compactConfig(
  record: Record<string, unknown>,
  omitKeys: readonly string[],
): Record<string, unknown> {
  const omitted = new Set(omitKeys);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (omitted.has(key) || value === undefined) continue;
    if (typeof value === "string" && value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function adapterIdForImageProvider(provider: DiffusionProviderPlugin): string {
  switch (provider.kind) {
    case "external_brain_agent":
      return "external_brain_image";
    case "external_agent_import":
      return "external_agent_import_image";
    case "agy_cli":
      return "agy_cli_image";
    case "codex_cli":
      return "codex_cli_image";
    case "mcp_tool":
      return provider.id.includes("comfy") ? "comfyui_mcp_image" : "companion_mcp_image";
    case "openai_compatible_image":
      return "openai_compat_http_image";
    case "http_protocol":
      return "http_protocol_image";
    case "cli_agent":
      return "cli_agent_image";
  }
}

function bindingForImageProvider(provider: DiffusionProviderPlugin): ResourceBinding {
  switch (provider.kind) {
    case "external_brain_agent":
    case "external_agent_import":
      return { kind: "external_brain", protocol: provider.protocolVersion };
    case "mcp_tool":
      return {
        kind: "companion_mcp",
        transport: provider.transport ?? "stdio",
        command: provider.command,
        args: provider.args ?? [],
        url: provider.url,
        env: provider.env ?? {},
        passEnv: provider.passEnv,
      };
    case "openai_compatible_image":
    case "http_protocol":
      return {
        kind: "http_api",
        endpointUrl: provider.endpointUrl,
        baseUrlEnv: provider.baseUrlEnv,
        apiKeyEnv: provider.apiKeyEnv,
        modelEnv: provider.modelEnv,
        env: provider.env ?? {},
        passEnv: provider.passEnv,
      };
    case "agy_cli":
    case "codex_cli":
    case "cli_agent":
      return {
        kind: "cli_agent",
        command: provider.command,
        args: provider.args ?? [],
        env: provider.env ?? {},
        passEnv: provider.passEnv,
      };
  }
}

function adapterIdForVideoProvider(provider: VideoProviderPlugin): string {
  switch (provider.kind) {
    case "external_brain_agent":
      return "external_brain_video";
    case "mcp_tool":
      return provider.id.includes("comfy") ? "comfyui_mcp_video" : "companion_mcp_video";
    case "http_api":
      return "http_protocol_video";
    case "cli_agent":
      return provider.id.includes("kling") ? "kling_cli_video" : "cli_agent_video";
  }
}

function bindingForVideoProvider(provider: VideoProviderPlugin): ResourceBinding {
  if (provider.kind === "external_brain_agent") {
    return { kind: "external_brain", protocol: provider.protocolVersion };
  }
  if (provider.kind === "mcp_tool") {
    return {
      kind: "companion_mcp",
      transport: provider.transport ?? "stdio",
      command: provider.command,
      args: provider.args ?? [],
      url: provider.url,
      env: provider.env ?? {},
      passEnv: provider.passEnv,
    };
  }
  if (provider.kind === "http_api") {
    return {
      kind: "http_api",
      endpointUrl: provider.url,
      baseUrlEnv: provider.baseUrlEnv,
      apiKeyEnv: provider.apiKeyEnv,
      modelEnv: provider.modelEnv,
      env: provider.env ?? {},
      passEnv: provider.passEnv,
    };
  }
  return {
    kind: "cli_agent",
    command: provider.command,
    args: provider.args ?? [],
    env: provider.env ?? {},
    passEnv: provider.passEnv,
  };
}

function adapterAndBindingForTool(
  pool: "modelingTools" | "browserCapture" | "audioTools" | "mediaTools" | "gameTools",
  tool: ToolchainPlugin,
): { adapterId: string; binding: ResourceBinding; tags: ResourceTag[] } {
  const categoryByPool: Record<typeof pool, ResourceTag> = {
    modelingTools: RESOURCE_CATEGORY_TAGS.modeling_tool,
    browserCapture: RESOURCE_CATEGORY_TAGS.browser_capture,
    audioTools: RESOURCE_CATEGORY_TAGS.audio_tool,
    mediaTools: RESOURCE_CATEGORY_TAGS.media_tool,
    gameTools: RESOURCE_CATEGORY_TAGS.game_tool,
  };
  const tags: ResourceTag[] = [categoryByPool[pool]];

  if (tool.id === "ffmpeg") {
    tags.push(
      "capability:transcode",
      "capability:crop_resize",
      "domain:shared",
      "transport:binary",
    );
    return {
      adapterId: "ffmpeg_binary",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "ffprobe") {
    tags.push("capability:media_probe", "domain:shared", "transport:binary");
    return {
      adapterId: "ffprobe_binary",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "imagemagick") {
    tags.push(
      "capability:crop_resize",
      "domain:shared",
      "transport:binary",
      "governance:opt_in_disabled",
    );
    return {
      adapterId: "imagemagick_binary",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "matte-cutout") {
    tags.push(
      "capability:matte_cutout",
      "domain:image",
      "transport:script_runtime",
      "governance:opt_in_disabled",
    );
    return {
      adapterId: "matte_cutout_script",
      binding: {
        kind: "script_runtime",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "manim") {
    tags.push("capability:manim", "domain:video", "transport:binary");
    return {
      adapterId: "manim_cli",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "chromium") {
    tags.push(
      "capability:browser_runtime",
      "capability:html_typeset",
      "domain:shared",
      "transport:binary",
    );
    return {
      adapterId: "chromium_browser",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "blender-3d") {
    tags.push("capability:3d_render", "domain:modeling", "transport:binary");
    return {
      adapterId: "blender_bpy_binary",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "sculta-mcp") {
    tags.push(
      "capability:3d_parametric",
      "domain:modeling",
      "transport:companion_mcp",
      "governance:external_gpl_process",
    );
    return {
      adapterId: "sculta_companion_mcp",
      binding: {
        kind: "companion_mcp",
        transport: tool.transport ?? "stdio",
        command: tool.command,
        args: tool.args,
        url: tool.url,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "godot") {
    tags.push("capability:game_engine", "capability:godot4", "domain:game", "transport:binary");
    return {
      adapterId: "godot_engine_binary",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "web-h5-runtime") {
    tags.push(
      "capability:game_engine",
      "capability:web_h5",
      "domain:game",
      "transport:npm_package",
    );
    return {
      adapterId: "web_h5_game_runtime",
      binding: {
        kind: "npm_package",
        packageName: "esbuild",
        args: tool.args,
      },
      tags,
    };
  }
  if (tool.id === "godot-export-templates") {
    tags.push(
      "capability:godot4_export",
      "domain:game",
      "transport:fs_pack",
      "governance:opt_in_disabled",
    );
    return {
      adapterId: "godot_export_templates_pack",
      binding: { kind: "fs_pack", rootPath: tool.command ?? "" },
      tags,
    };
  }
  if (tool.id === "wet-pixels") {
    tags.push(
      "capability:pixel_sprite_pipeline",
      "capability:godot_25d_pixel_stage",
      "domain:game",
      "transport:binary",
      "governance:opt_in_disabled",
    );
    return {
      adapterId: "wet_pixels_cli",
      binding: {
        kind: "binary",
        command: tool.command ?? "wet-pixels",
        args: tool.args,
        probeArgs: tool.probeArgs ?? ["doctor", "--json"],
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "edge-tts") {
    tags.push("capability:tts", "domain:video", "transport:binary");
    return {
      adapterId: "edge_tts_cli",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "kokoro-local") {
    tags.push("capability:tts", "domain:video", "transport:script_runtime");
    return {
      adapterId: "kokoro_local_script",
      binding: {
        kind: "script_runtime",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "openai-tts") {
    tags.push("capability:tts", "domain:video", "transport:http_api");
    return {
      adapterId: "openai_tts_http",
      binding: {
        kind: "http_api",
        baseUrlEnv: tool.baseUrlEnv,
        apiKeyEnv: tool.apiKeyEnv,
        modelEnv: tool.modelEnv,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "asr-whisper") {
    tags.push(
      "capability:asr",
      "domain:video",
      "transport:script_runtime",
      "governance:opt_in_disabled",
    );
    return {
      adapterId: "asr_whisper_script",
      binding: {
        kind: "script_runtime",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  if (tool.id === "sox") {
    tags.push(
      "capability:audio_synth",
      "domain:video",
      "transport:binary",
      "governance:opt_in_disabled",
    );
    return {
      adapterId: "sox_binary",
      binding: {
        kind: "binary",
        command: tool.command,
        args: tool.args,
        probeArgs: tool.probeArgs,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }

  if (tool.category === "tts") tags.push("capability:tts");
  if (tool.category === "asr_captions") tags.push("capability:asr");
  if (tool.category === "audio_synth") tags.push("capability:audio_synth");
  if (tool.transport) {
    tags.push("transport:companion_mcp");
    return {
      adapterId: tool.id,
      binding: {
        kind: "companion_mcp",
        transport: tool.transport,
        command: tool.command,
        args: tool.args,
        url: tool.url,
        env: tool.env ?? {},
        passEnv: tool.passEnv,
      },
      tags,
    };
  }
  tags.push("transport:binary");
  return {
    adapterId: tool.id,
    binding: {
      kind: "binary",
      command: tool.command,
      args: tool.args,
      probeArgs: tool.probeArgs,
      env: tool.env ?? {},
      passEnv: tool.passEnv,
    },
    tags,
  };
}

function domainTagsForAssetPack(pack: AssetPackPlugin): ResourceTag[] {
  const segments = pack.rootPath.replaceAll("\\", "/").split("/");
  const tags: ResourceTag[] = [];
  if (segments.includes("modeling")) tags.push("domain:modeling");
  else if (segments.includes("game")) tags.push("domain:game");
  else if (segments.includes("image")) tags.push("domain:image");
  else if (segments.includes("video")) tags.push("domain:video");
  else tags.push("domain:shared");

  if (
    pack.categories.includes("*") ||
    pack.categories.includes("image-templates") ||
    pack.categories.includes("style-anchors")
  ) {
    tags.push("domain:image");
  }
  return dedupeTags(tags);
}

function stripDuplicateRoleCandidates(
  roles: PluginRegistryConfig["roles"],
): PluginRegistryConfig["roles"] {
  if (!roles) return roles;
  const cleanBinding = <T extends { adapters?: unknown[]; candidates?: unknown[] } | undefined>(
    binding: T,
  ): T => {
    if (!binding) return binding;
    if (binding.adapters?.length && binding.candidates?.length) {
      const { candidates: _dup, ...rest } = binding;
      return rest as T;
    }
    return binding;
  };
  return {
    ...roles,
    ...(roles.director ? { director: cleanBinding(roles.director) } : {}),
    ...(roles.visualReviewer ? { visualReviewer: cleanBinding(roles.visualReviewer) } : {}),
    ...(roles.workers
      ? {
          workers: {
            ...roles.workers,
            ...(roles.workers.slots
              ? {
                  slots: Object.fromEntries(
                    Object.entries(roles.workers.slots).map(([slotId, slot]) => [
                      slotId,
                      cleanBinding(slot),
                    ]),
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Converts a v3/v4 `PluginRegistryConfig` to schema v5 with a unified Layer-2
 * `resources[]` pool and a top-level Layer-1 `executors` pool.
 *
 * Isolation invariant: every resource keeps its own unique `id` and independent `enabled`
 * state (e.g. `comfyui-mcp` and `comfyui-video-mcp` are NEVER merged).
 */
export function pluginRegistryToUnifiedResources(
  config: PluginRegistryConfig,
  options: { compact?: boolean } = {},
): UnifiedResourceRegistryFile {
  const resources: ResourcePoolEntry[] = [];

  // 1. Image Providers
  const imageIndexById = new Map<string, number>();
  for (const provider of allImageProviders(config)) {
    const binding = bindingForImageProvider(provider);
    const tags: ResourceTag[] = [
      RESOURCE_CATEGORY_TAGS.image_provider,
      "capability:t2i",
      "domain:image",
      `transport:${binding.kind}` as ResourceTag,
    ];
    if (!provider.enabled) tags.push("governance:opt_in_disabled");
    imageIndexById.set(provider.id, resources.length);
    resources.push(
      ResourcePoolEntrySchema.parse({
        id: provider.id,
        name: provider.name,
        adapterId: adapterIdForImageProvider(provider),
        enabled: provider.enabled,
        isDefault: provider.isDefault,
        tags: dedupeTags(tags),
        binding,
        config: compactConfig(provider as unknown as Record<string, unknown>, [
          "id",
          "name",
          "enabled",
          "isDefault",
          "notes",
          "transport",
          "command",
          "args",
          "url",
          "env",
          "passEnv",
          "endpointUrl",
          "baseUrlEnv",
          "apiKeyEnv",
          "modelEnv",
        ]),
        notes: provider.notes ?? "",
      }),
    );
  }

  // 2. Video Providers (merge into existing entry when the same ID carries both image & video roles)
  for (const provider of config.videoProviders) {
    const binding = bindingForVideoProvider(provider);
    const modeTags = (provider.modes ?? []).map((mode) => `capability:${mode}` as ResourceTag);
    const tags: ResourceTag[] = [
      RESOURCE_CATEGORY_TAGS.video_provider,
      ...modeTags,
      "domain:video",
      `transport:${binding.kind}` as ResourceTag,
    ];
    if (provider.id.includes("kling")) tags.push("governance:requires_oauth");
    if (!provider.enabled) tags.push("governance:opt_in_disabled");
    const videoConfig = compactConfig(provider as unknown as Record<string, unknown>, [
      "id",
      "name",
      "enabled",
      "isDefault",
      "notes",
      "transport",
      "command",
      "args",
      "url",
      "env",
      "passEnv",
      "baseUrlEnv",
      "apiKeyEnv",
      "modelEnv",
    ]);
    const existingImageIdx = imageIndexById.get(provider.id);
    if (existingImageIdx !== undefined) {
      const existing = resources[existingImageIdx]!;
      const mergedTags = dedupeTags([
        ...existing.tags.filter((tag) => tag !== "governance:opt_in_disabled"),
        ...tags.filter((tag) => tag !== "governance:opt_in_disabled"),
        ...(!(existing.enabled || provider.enabled)
          ? (["governance:opt_in_disabled"] as ResourceTag[])
          : []),
      ]);
      const sharedBinding =
        existing.binding.kind === "http_api" && binding.kind === "http_api"
          ? {
              ...existing.binding,
              modelEnv: undefined,
            }
          : existing.binding;
      const imageSubConfig = {
        ...existing.config,
        ...(existing.binding.kind === "http_api" && existing.binding.modelEnv
          ? { modelEnv: existing.binding.modelEnv }
          : {}),
      };
      const videoSubConfig = {
        ...videoConfig,
        ...(binding.kind === "http_api" && binding.modelEnv ? { modelEnv: binding.modelEnv } : {}),
      };
      const mergedEnabled = existing.enabled || provider.enabled;
      const dualDisabledTags: ResourceTag[] = [];
      if (mergedEnabled && !existing.enabled) {
        dualDisabledTags.push(RESOURCE_CATEGORY_TAGS.image_provider);
      }
      if (mergedEnabled && !provider.enabled) {
        dualDisabledTags.push(RESOURCE_CATEGORY_TAGS.video_provider);
      }
      const mergedEntry = ResourcePoolEntrySchema.parse({
        ...existing,
        adapterId:
          existing.id === "google-flow"
            ? "google_flow_http_api"
            : sharedBinding.kind === "http_api"
              ? "dual_http_media_provider"
              : existing.adapterId,
        enabled: mergedEnabled,
        isDefault: existing.isDefault || provider.isDefault,
        tags: mergedTags,
        ...(dualDisabledTags.length > 0 ? { disabledTags: dualDisabledTags } : {}),
        binding: sharedBinding,
        config: {
          image: imageSubConfig,
          video: videoSubConfig,
        },
      });
      resources.splice(existingImageIdx, 1);
      for (const [imgId, idx] of imageIndexById) {
        if (idx > existingImageIdx) imageIndexById.set(imgId, idx - 1);
      }
      imageIndexById.set(provider.id, resources.length);
      resources.push(mergedEntry);
      continue;
    }
    resources.push(
      ResourcePoolEntrySchema.parse({
        id: provider.id,
        name: provider.name,
        adapterId: adapterIdForVideoProvider(provider),
        enabled: provider.enabled,
        isDefault: provider.isDefault,
        tags: dedupeTags(tags),
        binding,
        config: videoConfig,
        notes: provider.notes ?? "",
      }),
    );
  }

  // 3-7. The 5 domain tool pools
  const toolPools = [
    "modelingTools",
    "browserCapture",
    "audioTools",
    "mediaTools",
    "gameTools",
  ] as const;
  for (const pool of toolPools) {
    for (const tool of config[pool]) {
      const { adapterId, binding, tags } = adapterAndBindingForTool(pool, tool);
      // Bindings without probeArgs keep them in config, including an explicit empty array.
      const probeArgsConfig =
        binding.kind === "binary" || binding.kind === "script_runtime"
          ? {}
          : { probeArgs: tool.probeArgs };
      resources.push(
        ResourcePoolEntrySchema.parse({
          id: tool.id,
          name: tool.name,
          adapterId,
          enabled: tool.enabled,
          required: tool.required,
          parentResourceId: tool.parentToolId,
          tags: dedupeTags(tags),
          binding,
          config: {
            ...compactConfig(tool as unknown as Record<string, unknown>, [
              "id",
              "name",
              "enabled",
              "required",
              "parentToolId",
              "notes",
              "command",
              "args",
              "probeArgs",
              "transport",
              "url",
              "env",
              "passEnv",
              "baseUrlEnv",
              "apiKeyEnv",
              "modelEnv",
            ]),
            ...probeArgsConfig,
          },
          notes: tool.notes ?? "",
        }),
      );
    }
  }

  // 8. Code Engines
  for (const engine of config.engines) {
    const tags: ResourceTag[] = [
      RESOURCE_CATEGORY_TAGS.code_engine,
      "domain:video",
      "transport:npm_package",
    ];
    if (engine.kind === "remotion_three_3d") tags.push("capability:webgl");
    if (engine.kind === "animation_primitives") tags.push("capability:motion_primitives");
    resources.push(
      ResourcePoolEntrySchema.parse({
        id: engine.id,
        name: engine.name,
        adapterId: "code_engine_pkg",
        enabled: engine.enabled,
        tags: dedupeTags(tags),
        binding: {
          kind: "npm_package",
          packageName: engine.packageName,
          command: engine.command,
          args: engine.args ?? [],
        },
        config: compactConfig(engine as unknown as Record<string, unknown>, [
          "id",
          "name",
          "enabled",
          "notes",
          "packageName",
          "command",
          "args",
        ]),
        notes: engine.notes ?? "",
      }),
    );
  }

  // 9. Asset Packs
  for (const pack of config.assetPacks) {
    const tags: ResourceTag[] = [
      RESOURCE_CATEGORY_TAGS.asset_pack,
      ...domainTagsForAssetPack(pack),
      "transport:fs_pack",
    ];
    if (!pack.enabled) tags.push("governance:opt_in_disabled");
    resources.push(
      ResourcePoolEntrySchema.parse({
        id: pack.id,
        name: pack.name,
        adapterId: "asset_pack_fs",
        enabled: pack.enabled,
        tags: dedupeTags(tags),
        binding: { kind: "fs_pack", rootPath: pack.rootPath, source: pack.source },
        config: compactConfig(pack as unknown as Record<string, unknown>, [
          "id",
          "name",
          "enabled",
          "notes",
          "rootPath",
          "source",
          "tags",
        ]),
        notes: pack.notes ?? "",
      }),
    );
  }

  const executorSource = config.executors ?? config.workers?.executors ?? {};

  const disabledSkills = config.skills.filter((s) => !s.enabled).map((s) => s.id);
  const baseRoles = config.roles
    ? {
        ...config.roles,
        brain: config.roles.brain ?? { enabled: true, entries: config.brains },
      }
    : {
        brain: { enabled: true, entries: config.brains },
      };
  const roles = options.compact ? stripDuplicateRoleCandidates(baseRoles) : baseRoles;

  return UnifiedResourceRegistryFileSchema.parse({
    schemaVersion: 5,
    mode: config.mode,
    ...(Object.keys(executorSource).length > 0 ? { executors: executorSource } : {}),
    resources,
    roles,
    skills: options.compact
      ? { disabled: disabledSkills }
      : {
          disabled: disabledSkills,
          entries: config.skills,
        },
  });
}

export interface LegacyResourcePoolsProjection {
  imageProviders: DiffusionProviderPlugin[];
  videoProviders: VideoProviderPlugin[];
  modelingTools: ToolchainPlugin[];
  browserCapture: ToolchainPlugin[];
  audioTools: ToolchainPlugin[];
  mediaTools: ToolchainPlugin[];
  gameTools: ToolchainPlugin[];
  engines: EngineLibraryPlugin[];
  assetPacks: AssetPackPlugin[];
  executors: Record<string, RegistryExecutorDefinition>;
}

function configFields(entry: ResourcePoolEntry): Record<string, unknown> {
  const cfg = entry.config ?? {};
  // Support both compact v5 (fields directly in config) and legacy intermediate config.raw
  const raw = cfg.raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  const { legacyPool: _legacyPool, ...rest } = cfg;
  return rest;
}

function disabledTagSet(entry: Pick<ResourcePoolEntry, "disabledTags">): Set<ResourceTag> {
  return new Set(resolveDisabledTags(entry));
}

function projectToolchain(
  entry: ResourcePoolEntry,
  fallbackCategory: ToolchainPlugin["category"],
  registry: ResourcePluginRegistry,
  categoryTag: ResourceTag,
): ToolchainPlugin {
  const base = configFields(entry);
  const binding = entry.binding;
  const disabled = disabledTagSet(entry);
  const effectiveCaps = registry
    .resolveEffectiveTags(entry)
    .filter((tag) => tag.startsWith("capability:"));
  const allCapsDisabled =
    effectiveCaps.length > 0 && effectiveCaps.every((tag) => disabled.has(tag));
  const configProbeArgs = entry.config?.probeArgs ?? base.probeArgs;
  const resolvedProbeArgs =
    binding.kind === "binary" || binding.kind === "script_runtime"
      ? binding.probeArgs.length
        ? binding.probeArgs
        : (configProbeArgs ?? [])
      : configProbeArgs;
  return ToolchainPluginSchema.parse({
    ...base,
    ...(resolvedProbeArgs !== undefined ? { probeArgs: resolvedProbeArgs } : {}),
    id: entry.id,
    name: entry.name,
    category: (base.category as ToolchainPlugin["category"] | undefined) ?? fallbackCategory,
    enabled: entry.enabled && !disabled.has(categoryTag) && !allCapsDisabled,
    required: entry.required ?? Boolean(base.required ?? false),
    ...(entry.parentResourceId ? { parentToolId: entry.parentResourceId } : {}),
    ...(binding.kind === "binary" || binding.kind === "script_runtime"
      ? {
          command: binding.command ?? (base.command as string | undefined),
          args: binding.args.length ? binding.args : ((base.args as string[] | undefined) ?? []),
          env: Object.keys(binding.env).length
            ? binding.env
            : (base.env as Record<string, string> | undefined),
          passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
        }
      : binding.kind === "companion_mcp"
        ? {
            transport: binding.transport,
            command: binding.command ?? (base.command as string | undefined),
            args: binding.args.length ? binding.args : ((base.args as string[] | undefined) ?? []),
            url: binding.url ?? (base.url as string | undefined),
            env: Object.keys(binding.env).length
              ? binding.env
              : (base.env as Record<string, string> | undefined),
            passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
          }
        : binding.kind === "http_api"
          ? {
              baseUrlEnv: binding.baseUrlEnv ?? (base.baseUrlEnv as string | undefined),
              apiKeyEnv: binding.apiKeyEnv ?? (base.apiKeyEnv as string | undefined),
              modelEnv: binding.modelEnv ?? (base.modelEnv as string | undefined),
              env: Object.keys(binding.env).length
                ? binding.env
                : (base.env as Record<string, string> | undefined),
              passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
            }
          : binding.kind === "fs_pack" && binding.rootPath
            ? { command: binding.rootPath }
            : {}),
    notes: entry.notes || (base.notes as string | undefined) || "",
  });
}

function configFieldsForCategory(
  entry: ResourcePoolEntry,
  category: "image" | "video",
): Record<string, unknown> {
  const base = configFields(entry);
  const sub = base[category];
  const sibling = category === "image" ? "video" : "image";
  if (sub && typeof sub === "object" && !Array.isArray(sub)) {
    const { [category]: _self, [sibling]: _other, ...shared } = base;
    return { ...shared, ...(sub as Record<string, unknown>) };
  }
  return base;
}

function projectImageProvider(entry: ResourcePoolEntry): DiffusionProviderPlugin {
  const base = configFieldsForCategory(entry, "image");
  const binding = entry.binding;
  const disabled = disabledTagSet(entry);
  const fallbackKind: DiffusionProviderPlugin["kind"] =
    binding.kind === "external_brain"
      ? "external_brain_agent"
      : binding.kind === "companion_mcp"
        ? "mcp_tool"
        : binding.kind === "http_api"
          ? entry.adapterId.includes("openai")
            ? "openai_compatible_image"
            : "http_protocol"
          : entry.adapterId.includes("agy")
            ? "agy_cli"
            : entry.adapterId.includes("codex")
              ? "codex_cli"
              : "cli_agent";
  return DiffusionProviderPluginSchema.parse({
    ...base,
    id: entry.id,
    name: entry.name,
    kind: (base.kind as DiffusionProviderPlugin["kind"] | undefined) ?? fallbackKind,
    enabled:
      entry.enabled &&
      !disabled.has(RESOURCE_CATEGORY_TAGS.image_provider) &&
      !disabled.has("capability:t2i"),
    isDefault: entry.isDefault ?? Boolean(base.isDefault ?? false),
    ...(binding.kind === "companion_mcp"
      ? {
          transport: binding.transport,
          command: binding.command ?? (base.command as string | undefined),
          args: binding.args.length ? binding.args : ((base.args as string[] | undefined) ?? []),
          url: binding.url ?? (base.url as string | undefined),
          env: Object.keys(binding.env).length
            ? binding.env
            : ((base.env as Record<string, string> | undefined) ?? {}),
          passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
        }
      : binding.kind === "cli_agent"
        ? {
            command: binding.command ?? (base.command as string | undefined),
            args: binding.args.length ? binding.args : ((base.args as string[] | undefined) ?? []),
            env: Object.keys(binding.env).length
              ? binding.env
              : ((base.env as Record<string, string> | undefined) ?? {}),
            passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
          }
        : binding.kind === "http_api"
          ? {
              endpointUrl: binding.endpointUrl ?? (base.endpointUrl as string | undefined),
              baseUrlEnv: binding.baseUrlEnv ?? (base.baseUrlEnv as string | undefined),
              apiKeyEnv: binding.apiKeyEnv ?? (base.apiKeyEnv as string | undefined),
              modelEnv: binding.modelEnv ?? (base.modelEnv as string | undefined),
              env: Object.keys(binding.env).length
                ? binding.env
                : ((base.env as Record<string, string> | undefined) ?? {}),
              passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
            }
          : {}),
    notes: entry.notes || (base.notes as string | undefined) || "",
  });
}

function projectVideoProvider(entry: ResourcePoolEntry): VideoProviderPlugin {
  const base = configFieldsForCategory(entry, "video");
  const binding = entry.binding;
  const disabled = disabledTagSet(entry);
  const rawModes = Array.isArray(base.modes)
    ? (base.modes as string[]).filter((mode) => typeof mode === "string" && mode.trim().length > 0)
    : ["i2v"];
  const activeModes = rawModes.filter((mode) => !disabled.has(`capability:${mode}` as ResourceTag));
  const allModesDisabled = rawModes.length > 0 && activeModes.length === 0;
  const fallbackKind: VideoProviderPlugin["kind"] =
    binding.kind === "external_brain"
      ? "external_brain_agent"
      : binding.kind === "companion_mcp"
        ? "mcp_tool"
        : binding.kind === "http_api"
          ? "http_api"
          : "cli_agent";
  return VideoProviderPluginSchema.parse({
    ...base,
    modes: allModesDisabled ? rawModes : activeModes,
    id: entry.id,
    name: entry.name,
    kind: (base.kind as VideoProviderPlugin["kind"] | undefined) ?? fallbackKind,
    enabled:
      entry.enabled && !disabled.has(RESOURCE_CATEGORY_TAGS.video_provider) && !allModesDisabled,
    isDefault: entry.isDefault ?? Boolean(base.isDefault ?? false),
    ...(binding.kind === "companion_mcp"
      ? {
          transport: binding.transport,
          command: binding.command ?? (base.command as string | undefined),
          args: binding.args.length ? binding.args : ((base.args as string[] | undefined) ?? []),
          url: binding.url ?? (base.url as string | undefined),
          env: Object.keys(binding.env).length
            ? binding.env
            : ((base.env as Record<string, string> | undefined) ?? {}),
          passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
        }
      : binding.kind === "cli_agent"
        ? {
            command: binding.command ?? (base.command as string | undefined),
            args: binding.args.length ? binding.args : ((base.args as string[] | undefined) ?? []),
            env: Object.keys(binding.env).length
              ? binding.env
              : ((base.env as Record<string, string> | undefined) ?? {}),
            passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
          }
        : binding.kind === "http_api"
          ? {
              url: binding.endpointUrl ?? (base.url as string | undefined),
              baseUrlEnv: binding.baseUrlEnv ?? (base.baseUrlEnv as string | undefined),
              apiKeyEnv: binding.apiKeyEnv ?? (base.apiKeyEnv as string | undefined),
              modelEnv: binding.modelEnv ?? (base.modelEnv as string | undefined),
              env: Object.keys(binding.env).length
                ? binding.env
                : ((base.env as Record<string, string> | undefined) ?? {}),
              passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
            }
          : {}),
    notes: entry.notes || (base.notes as string | undefined) || "",
  });
}

function projectEngine(entry: ResourcePoolEntry): EngineLibraryPlugin {
  const base = configFields(entry);
  const binding = entry.binding;
  const disabled = disabledTagSet(entry);
  return EngineLibraryPluginSchema.parse({
    ...base,
    id: entry.id,
    name: entry.name,
    kind: (base.kind as EngineLibraryPlugin["kind"] | undefined) ?? "custom_shot_library",
    enabled: entry.enabled && !disabled.has(RESOURCE_CATEGORY_TAGS.code_engine),
    ...(binding.kind === "npm_package"
      ? {
          packageName: binding.packageName ?? (base.packageName as string | undefined),
          command: binding.command ?? (base.command as string | undefined),
          args: binding.args.length ? binding.args : ((base.args as string[] | undefined) ?? []),
        }
      : {}),
    notes: entry.notes || (base.notes as string | undefined) || "",
  });
}

function projectAssetPack(
  entry: ResourcePoolEntry,
  registry: ResourcePluginRegistry,
): AssetPackPlugin {
  const base = configFields(entry);
  const binding = entry.binding;
  const disabled = disabledTagSet(entry);
  const effectiveTags = registry.resolveEffectiveTags(entry);
  const effectiveDomains = effectiveTags.filter((tag) => tag.startsWith("domain:"));
  const allDomainsDisabled =
    effectiveDomains.length > 0 && effectiveDomains.every((tag) => disabled.has(tag));
  return AssetPackPluginSchema.parse({
    ...base,
    id: entry.id,
    name: entry.name,
    enabled:
      entry.enabled && !disabled.has(RESOURCE_CATEGORY_TAGS.asset_pack) && !allDomainsDisabled,
    tags: effectiveTags,
    source:
      (binding.kind === "fs_pack" &&
      (binding.source === "builtin_presets" ||
        binding.source === "builtin_library" ||
        binding.source === "external_pack")
        ? binding.source
        : undefined) ??
      (base.source as AssetPackPlugin["source"] | undefined) ??
      "builtin_presets",
    rootPath:
      (binding.kind === "fs_pack" && binding.rootPath) ||
      (base.rootPath as string | undefined) ||
      ".",
    notes: entry.notes || (base.notes as string | undefined) || "",
  });
}

function projectExecutor(entry: ResourcePoolEntry): RegistryExecutorDefinition {
  const base = configFields(entry);
  const binding = entry.binding;
  const inferredKind =
    entry.adapterId.replace(/^role_executor_/, "") ||
    (binding.kind === "http_api" ? "builtin_api" : "codex_cli");
  return RegistryExecutorDefinitionSchema.parse({
    ...base,
    kind: (base.kind as string | undefined) ?? inferredKind,
    enabled: entry.enabled,
    ...(binding.kind === "cli_agent"
      ? {
          binary: binding.command ?? (base.binary as string | undefined),
          extraArgs: binding.args.length
            ? binding.args
            : ((base.extraArgs as string[] | undefined) ?? []),
          passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
        }
      : binding.kind === "http_api"
        ? {
            apiBaseUrl: binding.endpointUrl ?? (base.apiBaseUrl as string | undefined),
            apiKeyEnv: binding.apiKeyEnv ?? (base.apiKeyEnv as string | undefined),
            passEnv: binding.passEnv ?? (base.passEnv as string[] | undefined),
          }
        : {}),
    notes: entry.notes || (base.notes as string | undefined) || "",
  });
}

function isLegacyExecutorEntry(entry: ResourcePoolEntry): boolean {
  return entry.tags.includes(LEGACY_ROLE_EXECUTOR_TAG);
}

function isLegacyComputeEntry(entry: ResourcePoolEntry): boolean {
  return entry.tags.includes(RESOURCE_CATEGORY_TAGS.compute_backend);
}

function projectComputeBackend(entry: ResourcePoolEntry): ComputeBackendDefinition {
  const { binding, tags, enabled, name, adapterId, config, notes } = entry;
  return ComputeBackendDefinitionSchema.parse({
    binding,
    tags,
    enabled,
    name,
    adapterId,
    config,
    notes,
    supportedModes: config.supportedModes ?? ["batch_job"],
    supportedMountKinds: config.supportedMountKinds ?? ["gdrive", "s3_bucket", "hf_cache"],
  });
}

export function effectiveComputeMap(
  doc: UnifiedResourceRegistryFile,
): Map<string, ComputeBackendDefinition> {
  return new Map([
    ...doc.resources
      .filter(isLegacyComputeEntry)
      .map((entry) => [entry.id, projectComputeBackend(entry)] as const),
    ...Object.entries(doc.compute ?? {}),
  ]);
}

/**
 * Computes the 9 legacy resource category pools + `executors` directly from the unified
 * `resources[]` pool using authoritative `category:*` tags.
 */
export function projectLegacyResourcePools(
  entries: readonly ResourcePoolEntry[],
  registry: ResourcePluginRegistry = defaultResourcePluginRegistry,
): LegacyResourcePoolsProjection {
  const projection: LegacyResourcePoolsProjection = {
    imageProviders: [],
    videoProviders: [],
    modelingTools: [],
    browserCapture: [],
    audioTools: [],
    mediaTools: [],
    gameTools: [],
    engines: [],
    assetPacks: [],
    executors: {},
  };

  for (const entry of entries) {
    if (isLegacyComputeEntry(entry)) continue;
    if (isLegacyExecutorEntry(entry)) {
      projection.executors[entry.id] = projectExecutor(entry);
      continue;
    }
    const tags = new Set(registry.resolveEffectiveTags(entry));
    if (tags.has(RESOURCE_CATEGORY_TAGS.image_provider)) {
      projection.imageProviders.push(projectImageProvider(entry));
    }
    if (tags.has(RESOURCE_CATEGORY_TAGS.video_provider)) {
      projection.videoProviders.push(projectVideoProvider(entry));
    }
    if (
      !tags.has(RESOURCE_CATEGORY_TAGS.image_provider) &&
      !tags.has(RESOURCE_CATEGORY_TAGS.video_provider)
    ) {
      if (tags.has(RESOURCE_CATEGORY_TAGS.modeling_tool)) {
        projection.modelingTools.push(
          projectToolchain(entry, "modeling_3d", registry, RESOURCE_CATEGORY_TAGS.modeling_tool),
        );
      } else if (tags.has(RESOURCE_CATEGORY_TAGS.browser_capture)) {
        projection.browserCapture.push(
          projectToolchain(
            entry,
            "browser_runtime",
            registry,
            RESOURCE_CATEGORY_TAGS.browser_capture,
          ),
        );
      } else if (tags.has(RESOURCE_CATEGORY_TAGS.audio_tool)) {
        projection.audioTools.push(
          projectToolchain(entry, "tts", registry, RESOURCE_CATEGORY_TAGS.audio_tool),
        );
      } else if (tags.has(RESOURCE_CATEGORY_TAGS.media_tool)) {
        projection.mediaTools.push(
          projectToolchain(entry, "media_processor", registry, RESOURCE_CATEGORY_TAGS.media_tool),
        );
      } else if (tags.has(RESOURCE_CATEGORY_TAGS.game_tool)) {
        projection.gameTools.push(
          projectToolchain(
            entry,
            entry.parentResourceId ? "game_engine_addon" : "game_engine",
            registry,
            RESOURCE_CATEGORY_TAGS.game_tool,
          ),
        );
      } else if (tags.has(RESOURCE_CATEGORY_TAGS.code_engine)) {
        projection.engines.push(projectEngine(entry));
      } else if (tags.has(RESOURCE_CATEGORY_TAGS.asset_pack)) {
        projection.assetPacks.push(projectAssetPack(entry, registry));
      }
    }
  }

  return projection;
}

export function unifiedResourcesToPluginRegistryConfig(
  unified: UnifiedResourceRegistryFile,
  options: {
    registry?: ResourcePluginRegistry;
    skillsCatalog?: SkillPlugin[];
  } = {},
): PluginRegistryConfig {
  const parsed = UnifiedResourceRegistryFileSchema.parse(unified);
  const pools = projectLegacyResourcePools(parsed.resources, options.registry);
  const executors = { ...pools.executors, ...parsed.executors };
  let skills: SkillPlugin[] = [];
  if (Array.isArray(parsed.skills)) {
    skills = parsed.skills;
  } else if (parsed.skills) {
    const disabledSet = new Set(parsed.skills.disabled);
    const sourceEntries = parsed.skills.entries ?? options.skillsCatalog ?? [];
    skills = sourceEntries.map((entry) => ({
      ...entry,
      enabled: !disabledSet.has(entry.id),
    }));
  } else if (options.skillsCatalog) {
    skills = options.skillsCatalog;
  }

  const brains = parsed.roles?.brain?.entries ?? [];
  return PluginRegistryConfigSchema.parse({
    // The projected shape uses v4, which gives top-level roles the same precedence as v5.
    schemaVersion: 4,
    mode: parsed.mode,
    brains,
    executors,
    roles: parsed.roles,
    imageProviders: pools.imageProviders,
    videoProviders: pools.videoProviders,
    modelingTools: pools.modelingTools,
    browserCapture: pools.browserCapture,
    audioTools: pools.audioTools,
    mediaTools: pools.mediaTools,
    gameTools: pools.gameTools,
    engines: pools.engines,
    assetPacks: pools.assetPacks,
    skills,
    workers: {
      enabled: parsed.roles?.workers?.enabled ?? false,
      executors,
      ...(parsed.roles?.workers?.notes ? { notes: parsed.roles.workers.notes } : {}),
    },
  });
}

function applyProjectedChanges<T extends object>(native: T, before: T, after: T): T {
  const next = { ...native };
  for (const key of Object.keys({ ...before, ...after }) as Array<keyof T>) {
    if (isDeepStrictEqual(before[key], after[key])) continue;
    if (after[key] === undefined) delete next[key];
    else next[key] = after[key];
  }
  return next;
}

/** Persists changes from the plugin view while retaining native-only resource metadata. */
export function updateUnifiedResourceRegistryFromProjection(
  native: UnifiedResourceRegistryFile,
  before: PluginRegistryConfig,
  after: PluginRegistryConfig,
): UnifiedResourceRegistryFile {
  const previous = pluginRegistryToUnifiedResources(before);
  const next = pluginRegistryToUnifiedResources(after);
  const previousById = new Map(previous.resources.map((entry) => [entry.id, entry]));
  const resources = new Map(native.resources.map((entry) => [entry.id, entry]));
  const nextIds = new Set(next.resources.map((entry) => entry.id));
  for (const id of previousById.keys()) {
    const original = resources.get(id);
    if (!nextIds.has(id) && original && !isLegacyComputeEntry(original)) resources.delete(id);
  }
  for (const entry of next.resources) {
    const original = resources.get(entry.id);
    const projected = previousById.get(entry.id);
    if (!original || !projected) {
      resources.set(entry.id, { ...entry, compute: original?.compute });
      continue;
    }
    if (isDeepStrictEqual(projected, entry)) continue;
    const origCfg = configFields(original);
    const isDualCategory =
      origCfg.image &&
      typeof origCfg.image === "object" &&
      !Array.isArray(origCfg.image) &&
      origCfg.video &&
      typeof origCfg.video === "object" &&
      !Array.isArray(origCfg.video) &&
      entry.config.image &&
      typeof entry.config.image === "object" &&
      !Array.isArray(entry.config.image) &&
      entry.config.video &&
      typeof entry.config.video === "object" &&
      !Array.isArray(entry.config.video);
    const config = isDualCategory
      ? {
          ...origCfg,
          image: applyProjectedChanges(
            origCfg.image as Record<string, unknown>,
            (projected.config.image ?? {}) as Record<string, unknown>,
            entry.config.image as Record<string, unknown>,
          ),
          video: applyProjectedChanges(
            origCfg.video as Record<string, unknown>,
            (projected.config.video ?? {}) as Record<string, unknown>,
            entry.config.video as Record<string, unknown>,
          ),
        }
      : applyProjectedChanges(origCfg, projected.config, entry.config);
    const binding = isDeepStrictEqual(projected.binding, entry.binding)
      ? original.binding
      : projected.binding.kind === entry.binding.kind &&
          original.binding.kind === entry.binding.kind
        ? applyProjectedChanges(original.binding, projected.binding, entry.binding)
        : entry.binding;
    const origDisabled = resolveDisabledTags(original);
    const projDisabled = resolveDisabledTags(projected);
    const nextDisabled = resolveDisabledTags(entry);
    const mergedDisabled = dedupeTags([
      ...origDisabled.filter((tag) => !projDisabled.includes(tag) || nextDisabled.includes(tag)),
      ...nextDisabled.filter((tag) => !projDisabled.includes(tag)),
    ]);
    const updatedEntry = {
      ...applyProjectedChanges(original, projected, entry),
      compute: original.compute,
      tags: dedupeTags([
        ...original.tags.filter((tag) => !projected.tags.includes(tag) || entry.tags.includes(tag)),
        ...entry.tags.filter((tag) => !projected.tags.includes(tag)),
      ]),
      binding,
      config:
        original.config.raw &&
        typeof original.config.raw === "object" &&
        !Array.isArray(original.config.raw)
          ? { ...original.config, raw: config }
          : config,
    };
    if (mergedDisabled.length > 0) {
      updatedEntry.disabledTags = mergedDisabled;
    } else {
      delete updatedEntry.disabledTags;
    }
    resources.set(entry.id, updatedEntry);
  }
  // Legacy executor entries are lifted to the v5 executor pool on write.
  return UnifiedResourceRegistryFileSchema.parse({
    ...next,
    executors: isDeepStrictEqual(previous.executors, next.executors)
      ? native.executors
      : next.executors,
    compute: native.compute,
    resources: [...resources.values()].filter(
      (entry) =>
        !isLegacyExecutorEntry(entry) &&
        !(isLegacyComputeEntry(entry) && Object.hasOwn(native.compute ?? {}, entry.id)),
    ),
    roles: isDeepStrictEqual(previous.roles, next.roles) ? native.roles : next.roles,
    skills: isDeepStrictEqual(previous.skills, next.skills) ? native.skills : next.skills,
  });
}

export interface UnifiedResourceRegistryOverride {
  schemaVersion?: 5;
  mode?: UnifiedResourceRegistryFile["mode"];
  mergeStrategy?: "replace";
  resources?: Array<Record<string, unknown>>;
  resourceOrder?: string[];
  executors?: Record<string, Record<string, unknown>> | null;
  compute?: Record<string, Record<string, unknown>> | null;
  roles?: Record<string, unknown> | null;
  skills?: UnifiedResourceRegistryFile["skills"] | Record<string, unknown> | null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUnifiedResourceRegistryOverride(
  value: unknown,
): value is UnifiedResourceRegistryOverride {
  if (!isObjectRecord(value)) return false;
  const { schemaVersion, resources, executors, compute } = value;
  return (
    schemaVersion === 5 ||
    (schemaVersion === undefined &&
      (Array.isArray(resources) || isObjectRecord(executors) || isObjectRecord(compute)))
  );
}

type FieldMerge = (base: unknown, override: unknown) => unknown;

function mergeRecordFields(
  base: unknown,
  override: unknown,
  fields: Record<string, FieldMerge> = {},
): unknown {
  if (override === undefined) return base;
  if (!isObjectRecord(base) || !isObjectRecord(override)) return override;
  const merged = { ...base, ...override };
  for (const [key, merge] of Object.entries(fields)) {
    if (Object.hasOwn(override, key)) merged[key] = merge(base[key], override[key]);
  }
  return merged;
}

function mergeBinding(base: unknown, override: unknown, fields?: Record<string, FieldMerge>) {
  if (
    isObjectRecord(base) &&
    isObjectRecord(override) &&
    override.kind &&
    base.kind !== override.kind
  ) {
    return override;
  }
  return mergeRecordFields(base, override, fields);
}

const mergeResourceFields: FieldMerge = (base, override) =>
  mergeRecordFields(base, override, {
    binding: mergeBinding,
    config: (previous, next) =>
      mergeRecordFields(previous, next, { image: mergeRecordFields, video: mergeRecordFields }),
    compute: (previous, next) =>
      mergeRecordFields(previous, next, {
        lastUsed: (previousLastUsed, nextLastUsed) =>
          mergeRecordFields(previousLastUsed, nextLastUsed, { mounts: mergeRecordFields }),
      }),
    tags: (previous, next) => (Array.isArray(next) ? next : previous),
    disabledTags: (previous, next) =>
      Array.isArray(next) ? (next.length ? next : undefined) : previous,
  });

const mergeComputeFields: FieldMerge = (base, override) =>
  mergeRecordFields(base, override, {
    binding: (previous, next) => mergeBinding(previous, next, { env: mergeRecordFields }),
    defaultMounts: mergeRecordFields,
    config: mergeRecordFields,
  });

const mergeRoleFields: FieldMerge = (base, override) =>
  mergeRecordFields(base, override, {
    brain: mergeRecordFields,
    director: mergeRecordFields,
    visualReviewer: mergeRecordFields,
    workers: mergeRecordFields,
  });

const mergeSkillFields: FieldMerge = (base, override) => {
  if (!isObjectRecord(override) || Object.hasOwn(override, "entries")) return override;
  return mergeRecordFields(Array.isArray(base) ? { entries: base } : base, override);
};

function mergeOverrideEntry(base: unknown, raw: Record<string, unknown>, merge: FieldMerge) {
  const { $replace, ...fields } = raw;
  return $replace === true ? fields : merge(base, fields);
}

function mergeOverrideSection(base: unknown, override: unknown, merge: FieldMerge): unknown {
  if (override === undefined) return base;
  if (override === null) return undefined;
  return isObjectRecord(override) ? mergeOverrideEntry(base, override, merge) : override;
}

function mergeOverridePool<T>(
  base: Record<string, T> | undefined,
  override: Record<string, Record<string, unknown>> | null | undefined,
  merge: FieldMerge,
  parse: (value: unknown) => T,
): Record<string, T> | undefined {
  if (override === undefined) return base;
  if (override === null) return undefined;
  const entries = new Map(Object.entries(base ?? {}));
  for (const [id, { $remove, ...definition }] of Object.entries(override)) {
    if ($remove === true) entries.delete(id);
    else entries.set(id, parse(mergeOverrideEntry(entries.get(id), definition, merge)));
  }
  return Object.fromEntries(entries);
}

export function mergeUnifiedResourceRegistries(
  base: UnifiedResourceRegistryFile,
  override: UnifiedResourceRegistryOverride,
): UnifiedResourceRegistryFile {
  if (override.mergeStrategy === "replace") {
    return UnifiedResourceRegistryFileSchema.parse({ ...override, schemaVersion: 5 });
  }
  const resources = new Map(base.resources.map((entry) => [entry.id, entry]));
  for (const raw of override.resources ?? []) {
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) continue;
    if (raw.$remove === true) {
      resources.delete(id);
      continue;
    }
    resources.set(
      id,
      ResourcePoolEntrySchema.parse(
        mergeOverrideEntry(resources.get(id), { ...raw, id }, mergeResourceFields),
      ),
    );
  }
  const order = new Set([...(override.resourceOrder ?? []), ...resources.keys()]);
  const executors = mergeOverridePool(
    base.executors,
    override.executors,
    mergeRecordFields,
    RegistryExecutorDefinitionSchema.parse,
  );
  const compute = mergeOverridePool(
    base.compute,
    override.compute,
    mergeComputeFields,
    ComputeBackendDefinitionSchema.parse,
  );
  const roles = mergeOverrideSection(base.roles, override.roles, mergeRoleFields);
  const skills = mergeOverrideSection(base.skills, override.skills, mergeSkillFields);

  return UnifiedResourceRegistryFileSchema.parse({
    schemaVersion: 5,
    mode: override.mode ?? base.mode,
    ...(executors !== undefined ? { executors } : {}),
    ...(compute !== undefined ? { compute } : {}),
    resources: [...order].flatMap((id) => resources.get(id) ?? []),
    ...(roles !== undefined ? { roles } : {}),
    ...(skills !== undefined ? { skills } : {}),
  });
}

function diffOverrideEntry(
  base: object | undefined,
  next: object,
  merge: FieldMerge,
): Record<string, unknown> | undefined {
  if (isDeepStrictEqual(base, next)) return undefined;
  const fields = Object.fromEntries(Object.entries(next));
  if (!base) return fields;
  const previous = Object.fromEntries(Object.entries(base));
  const patch = Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => !isDeepStrictEqual(previous[key], value)),
  );
  // A full entry replacement is necessary when merging would restore a removed field.
  return isDeepStrictEqual(merge(base, patch), next) ? patch : { ...fields, $replace: true };
}

function diffOverridePool<T extends object>(
  base: Record<string, T> | undefined,
  next: Record<string, T> | undefined,
  merge: FieldMerge,
): Record<string, Record<string, unknown>> | null | undefined {
  if (!next) return base ? null : undefined;
  const changes = new Map<string, Record<string, unknown>>();
  for (const [id, entry] of Object.entries(next)) {
    const patch = diffOverrideEntry(
      base && Object.hasOwn(base, id) ? base[id] : undefined,
      entry,
      merge,
    );
    if (patch) changes.set(id, patch);
  }
  for (const id of Object.keys(base ?? {})) {
    if (!Object.hasOwn(next, id)) changes.set(id, { $remove: true });
  }
  return !base || changes.size ? Object.fromEntries(changes) : undefined;
}

/** Writes only the differences from the base while retaining deletion and ordering semantics. */
export function computeSparseUnifiedOverride(
  base: UnifiedResourceRegistryFile,
  next: UnifiedResourceRegistryFile,
): UnifiedResourceRegistryOverride {
  const override: UnifiedResourceRegistryOverride = { schemaVersion: 5 };
  if (base.mode !== next.mode) override.mode = next.mode;
  const executors = diffOverridePool(base.executors, next.executors, mergeRecordFields);
  if (executors !== undefined) override.executors = executors;
  const compute = diffOverridePool(base.compute, next.compute, mergeComputeFields);
  if (compute !== undefined) override.compute = compute;
  const roles = next.roles
    ? diffOverrideEntry(base.roles, next.roles, mergeRoleFields)
    : base.roles && null;
  if (roles !== undefined) override.roles = roles;
  if (!isDeepStrictEqual(base.skills, next.skills)) {
    override.skills = isObjectRecord(next.skills)
      ? diffOverrideEntry(
          isObjectRecord(base.skills) || Array.isArray(base.skills) ? base.skills : undefined,
          next.skills,
          mergeSkillFields,
        )
      : (next.skills ?? null);
  }

  const baseById = new Map(base.resources.map((entry) => [entry.id, entry]));
  const nextIds = next.resources.map(({ id }) => id);
  const nextIdSet = new Set(nextIds);
  const resources: Array<Record<string, unknown>> = [];
  for (const entry of next.resources) {
    const patch = diffOverrideEntry(baseById.get(entry.id), entry, mergeResourceFields);
    if (patch) resources.push({ ...patch, id: entry.id });
  }
  for (const id of baseById.keys()) {
    if (!nextIdSet.has(id)) resources.push({ id, $remove: true });
  }
  if (resources.length) override.resources = resources;
  const mergedOrder = [
    ...[...baseById.keys()].filter((id) => nextIdSet.has(id)),
    ...nextIds.filter((id) => !baseById.has(id)),
  ];
  if (!isDeepStrictEqual(mergedOrder, nextIds)) override.resourceOrder = nextIds;
  return override;
}

export function hydrateConfiguredComputeFromUnified(
  unified: UnifiedResourceRegistryFile,
  context: PlatformConfigContext,
): void {
  context.setConfiguredCompute(
    Array.from(
      effectiveComputeMap(unified),
      ([id, { enabled, adapterId, supportedModes, supportedMountKinds }]) => ({
        id,
        enabled,
        adapterId,
        supportedModes,
        supportedMountKinds,
      }),
    ),
  );
}

function categoryNameOfEntry(entry: ResourcePoolEntry, registry: ResourcePluginRegistry): string {
  const tag = registry.resolveEffectiveTags(entry).find((t) => t.startsWith("category:"));
  return tag ? tag.slice("category:".length) : "resources";
}

function detectPoolEnableChanges<T extends { enabled: boolean }>(
  previous: ReadonlyMap<string, T>,
  next: ReadonlyMap<string, T>,
  categoryOf: (entry: T) => string,
): PendingEnableApproval[] {
  const changes: PendingEnableApproval[] = [];

  for (const [id, entry] of next) {
    const prev = previous.get(id);
    if (!prev) {
      if (entry.enabled) {
        changes.push({
          category: categoryOf(entry),
          id,
          action: "added_enabled",
          previousEnabled: null,
          requestedEnabled: true,
        });
      }
      continue;
    }
    if (prev.enabled !== entry.enabled) {
      changes.push({
        category: categoryOf(entry),
        id,
        action: "toggled",
        previousEnabled: prev.enabled,
        requestedEnabled: entry.enabled,
      });
    }
  }

  for (const [id, prev] of previous) {
    if (!next.has(id) && prev.enabled) {
      changes.push({
        category: categoryOf(prev),
        id,
        action: "removed",
        previousEnabled: true,
        requestedEnabled: null,
      });
    }
  }

  return changes;
}

function effectiveExecutorsMap(doc: UnifiedResourceRegistryFile) {
  return new Map([
    ...doc.resources
      .filter(isLegacyExecutorEntry)
      .map((entry) => [entry.id, projectExecutor(entry)] as const),
    ...Object.entries(doc.executors ?? {}),
  ]);
}

export function detectUnifiedResourceEnableChanges(
  previous: UnifiedResourceRegistryFile,
  next: UnifiedResourceRegistryFile,
  registry: ResourcePluginRegistry = defaultResourcePluginRegistry,
): PendingEnableApproval[] {
  const isRegularResource = (entry: ResourcePoolEntry) =>
    !isLegacyExecutorEntry(entry) && !isLegacyComputeEntry(entry);
  const prevResources = previous.resources.filter(isRegularResource);
  const nextResources = next.resources.filter(isRegularResource);
  const prevResourceMap = new Map(prevResources.map((entry) => [entry.id, entry]));
  const nextResourceMap = new Map(nextResources.map((entry) => [entry.id, entry]));
  const tagChanges: PendingEnableApproval[] = [];
  for (const [id, nextEntry] of nextResourceMap) {
    const prevEntry = prevResourceMap.get(id);
    if (!prevEntry) continue;
    const prevDisabled = new Set(prevEntry.disabledTags ?? []);
    const nextDisabled = new Set(nextEntry.disabledTags ?? []);
    for (const tag of new Set([...prevDisabled, ...nextDisabled])) {
      if (prevDisabled.has(tag) === nextDisabled.has(tag)) continue;
      const wasEnabled = prevEntry.enabled && !prevDisabled.has(tag);
      const nowEnabled = nextEntry.enabled && !nextDisabled.has(tag);
      if (wasEnabled === nowEnabled) continue;
      const category = tag.startsWith("category:")
        ? tag.slice("category:".length)
        : categoryNameOfEntry(nextEntry, registry);
      tagChanges.push({
        category,
        id: `${nextEntry.id}#${tag}`,
        action: "toggled",
        previousEnabled: wasEnabled,
        requestedEnabled: nowEnabled,
      });
    }
  }
  const changes = [
    ...detectPoolEnableChanges(prevResourceMap, nextResourceMap, (entry) =>
      categoryNameOfEntry(entry, registry),
    ),
    ...tagChanges,
    ...detectPoolEnableChanges(
      effectiveExecutorsMap(previous),
      effectiveExecutorsMap(next),
      () => "executors",
    ),
    ...detectPoolEnableChanges(
      effectiveComputeMap(previous),
      effectiveComputeMap(next),
      () => "compute",
    ),
  ];

  const prevDisabledSkills = new Set(
    Array.isArray(previous.skills)
      ? previous.skills.filter((s) => !s.enabled).map((s) => s.id)
      : (previous.skills?.disabled ?? []),
  );
  const nextDisabledSkills = new Set(
    Array.isArray(next.skills)
      ? next.skills.filter((s) => !s.enabled).map((s) => s.id)
      : (next.skills?.disabled ?? []),
  );
  for (const id of new Set([...prevDisabledSkills, ...nextDisabledSkills])) {
    const wasEnabled = !prevDisabledSkills.has(id);
    const nowEnabled = !nextDisabledSkills.has(id);
    if (wasEnabled !== nowEnabled) {
      changes.push({
        category: "skills",
        id,
        action: "toggled",
        previousEnabled: wasEnabled,
        requestedEnabled: nowEnabled,
      });
    }
  }

  const compareRoleToggle = (
    category: string,
    id: string,
    prevEnabled: boolean | null,
    nextEnabled: boolean | null,
  ) => {
    if (prevEnabled === nextEnabled || (prevEnabled === null && nextEnabled === false)) return;
    changes.push({
      category,
      id,
      previousEnabled: prevEnabled,
      requestedEnabled: nextEnabled,
      action: nextEnabled === null ? "removed" : prevEnabled === null ? "added_enabled" : "toggled",
    });
  };
  const compareRoleAdapters = (category: string, prevRaw: unknown, nextRaw: unknown) => {
    const toMap = (arr: unknown) => {
      const m = new Map<string, boolean>();
      if (!Array.isArray(arr)) return m;
      for (const item of arr) {
        if (!item || typeof item !== "object") continue;
        const rec = item as { candidateId?: string; executorId?: string; enabled?: boolean };
        const id = rec.candidateId ?? rec.executorId;
        if (typeof id === "string" && id.trim()) m.set(id, rec.enabled === true);
      }
      return m;
    };
    const before = toMap(prevRaw);
    const after = toMap(nextRaw);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      compareRoleToggle(category, id, before.get(id) ?? null, after.get(id) ?? null);
    }
  };
  const prevRoles = (previous.roles ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const nextRoles = (next.roles ?? {}) as Record<string, Record<string, unknown> | undefined>;
  for (const [roleKey, label] of [
    ["director", "director"],
    ["visualReviewer", "visual_reviewer"],
    ["workers", "workers"],
  ] as const) {
    const prevRole = prevRoles[roleKey];
    const nextRole = nextRoles[roleKey];
    if (!prevRole && !nextRole) continue;
    compareRoleToggle(
      "roles",
      label,
      prevRole ? prevRole.enabled !== false : null,
      nextRole ? nextRole.enabled !== false : null,
    );
    compareRoleAdapters(
      `roles.${label}.adapters`,
      prevRole?.adapters ?? prevRole?.candidates,
      nextRole?.adapters ?? nextRole?.candidates,
    );
  }

  return changes;
}
