import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../../platform/config/envCheck.js";
import {
  RESOURCE_CATEGORY_TAGS,
  type ResourceAdapterPlugin,
  type ResourceBindingKind,
  type ResourcePoolEntry,
  type ResourceTag,
} from "../../../platform/resources/contracts.js";

function resolveCommand(command: string | undefined): string | undefined {
  const trimmed = command?.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) {
    return fs.statSync(trimmed, { throwIfNoEntry: false })?.isFile() ? trimmed : undefined;
  }
  return resolveCommandOnPath(trimmed);
}

function makeSimpleAdapter(spec: {
  adapterId: string;
  name: string;
  bindingKind: ResourceBindingKind;
  canonicalTags: readonly ResourceTag[];
  defaultCommand?: string;
  alwaysReadyDetail?: string;
}): ResourceAdapterPlugin {
  return {
    adapterId: spec.adapterId,
    name: spec.name,
    bindingKind: spec.bindingKind,
    canonicalTags: spec.canonicalTags,
    allowedInstanceTagPrefixes: ["domain:", "capability:", "governance:"],
    probe(entry: ResourcePoolEntry, ctx) {
      if (spec.alwaysReadyDetail) {
        return {
          toolId: entry.id,
          available: true,
          status: "ready",
          detail: spec.alwaysReadyDetail,
        };
      }
      const b = entry.binding;
      if (b.kind === "http_api") {
        const env = ctx.env ?? process.env;
        const hasEndpoint = Boolean(b.endpointUrl || (b.baseUrlEnv && env[b.baseUrlEnv]?.trim()));
        const hasKey = !b.apiKeyEnv || Boolean(env[b.apiKeyEnv]?.trim());
        const ok = hasEndpoint && hasKey;
        return {
          toolId: entry.id,
          available: ok,
          status: ok ? "ready" : "blocked",
          resolvedPath: b.endpointUrl,
          detail: ok
            ? `HTTP API adapter '${spec.adapterId}' configured for '${entry.id}'.`
            : `Missing HTTP endpoint or API key env for '${entry.id}'.`,
        };
      }
      if (b.kind === "companion_mcp") {
        if (b.transport === "http") {
          const ok = Boolean(b.url && /^https?:\/\//i.test(b.url));
          return {
            toolId: entry.id,
            available: ok,
            status: ok ? "ready" : "blocked",
            resolvedPath: b.url,
            detail: ok ? `HTTP companion MCP ready (${b.url}).` : `Invalid or missing MCP URL for '${entry.id}'.`,
          };
        }
        const cmd = b.command || spec.defaultCommand;
        const resolved = resolveCommand(cmd);
        return {
          toolId: entry.id,
          available: Boolean(resolved),
          status: resolved ? "ready" : "blocked",
          resolvedPath: resolved,
          detail: resolved ? `MCP command '${cmd}' resolved at ${resolved}` : `MCP command '${cmd || "(unset)"}' not found on PATH.`,
        };
      }
      if (b.kind === "fs_pack") {
        const target = b.rootPath ? path.resolve(ctx.repoRoot, b.rootPath) : "";
        const ok = Boolean(target && fs.existsSync(target));
        return {
          toolId: entry.id,
          available: ok,
          status: ok ? "ready" : "blocked",
          resolvedPath: ok ? target : undefined,
          detail: ok ? `Asset pack directory found at ${target}` : `Asset pack path '${b.rootPath}' does not exist.`,
        };
      }
      if (b.kind === "npm_package") {
        const pkgName = b.packageName;
        const localPkg = pkgName ? path.join(ctx.repoRoot, "node_modules", pkgName) : undefined;
        const ok = !pkgName || pkgName.startsWith("videocreator/") || Boolean(localPkg && fs.existsSync(localPkg));
        return {
          toolId: entry.id,
          available: ok,
          status: ok ? "ready" : "blocked",
          resolvedPath: localPkg && fs.existsSync(localPkg) ? localPkg : undefined,
          detail: ok ? `Code engine '${entry.id}' ready.` : `NPM package '${pkgName}' is not installed.`,
        };
      }
      const cmd = ("command" in b ? b.command : undefined) || spec.defaultCommand;
      const resolved = resolveCommand(cmd);
      return {
        toolId: entry.id,
        available: Boolean(resolved),
        status: resolved ? "ready" : "blocked",
        resolvedPath: resolved,
        detail: resolved ? `CLI command '${cmd}' resolved at ${resolved}` : `CLI command '${cmd || "(unset)"}' not found on PATH.`,
      };
    },
  };
}

export const PROVIDER_AND_EXECUTOR_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  // Image providers
  makeSimpleAdapter({
    adapterId: "external_brain_image",
    name: "External Brain Image Delegation Adapter",
    bindingKind: "external_brain",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:external_brain"],
    alwaysReadyDetail: "Delegates image generation to external Brain's built-in image tool.",
  }),
  makeSimpleAdapter({
    adapterId: "external_agent_import_image",
    name: "External Agent Image Import Adapter",
    bindingKind: "external_brain",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:external_brain"],
    alwaysReadyDetail: "Imports externally generated image plates from disk.",
  }),
  makeSimpleAdapter({
    adapterId: "agy_cli_image",
    name: "Antigravity CLI Image Adapter",
    bindingKind: "cli_agent",
    defaultCommand: "agy",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:cli_agent"],
  }),
  makeSimpleAdapter({
    adapterId: "codex_cli_image",
    name: "Codex CLI Image Adapter",
    bindingKind: "cli_agent",
    defaultCommand: "codex",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:cli_agent"],
  }),
  makeSimpleAdapter({
    adapterId: "comfyui_mcp_image",
    name: "ComfyUI Companion MCP Image Adapter",
    bindingKind: "companion_mcp",
    defaultCommand: "uvx",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:companion_mcp"],
  }),
  makeSimpleAdapter({
    adapterId: "companion_mcp_image",
    name: "Generic Companion MCP Image Adapter",
    bindingKind: "companion_mcp",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:companion_mcp"],
  }),
  makeSimpleAdapter({
    adapterId: "openai_compat_http_image",
    name: "OpenAI-Compatible Image HTTP Adapter",
    bindingKind: "http_api",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:http_api"],
  }),
  makeSimpleAdapter({
    adapterId: "http_protocol_image",
    name: "HTTP Reference Protocol Image Adapter",
    bindingKind: "http_api",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:http_api"],
  }),
  makeSimpleAdapter({
    adapterId: "cli_agent_image",
    name: "CLI Reference Protocol Image Adapter",
    bindingKind: "cli_agent",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.image_provider, "capability:t2i", "transport:cli_agent"],
  }),

  // Video diffusion providers
  makeSimpleAdapter({
    adapterId: "external_brain_video",
    name: "External Brain Video Delegation Adapter",
    bindingKind: "external_brain",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.video_provider,
      "capability:t2v",
      "capability:i2v",
      "transport:external_brain",
    ],
    alwaysReadyDetail: "Delegates video generation to external Brain.",
  }),
  makeSimpleAdapter({
    adapterId: "kling_cli_video",
    name: "Kling AI Official Plugin CLI Video Adapter",
    bindingKind: "cli_agent",
    defaultCommand: "kling-plugin",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.video_provider,
      "capability:t2v",
      "capability:i2v",
      "transport:cli_agent",
      "governance:requires_oauth",
    ],
  }),
  makeSimpleAdapter({
    adapterId: "comfyui_mcp_video",
    name: "ComfyUI Companion MCP Video Adapter",
    bindingKind: "companion_mcp",
    defaultCommand: "uvx",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.video_provider, "capability:t2v", "capability:i2v", "transport:companion_mcp"],
  }),
  makeSimpleAdapter({
    adapterId: "companion_mcp_video",
    name: "Generic Companion MCP Video Adapter",
    bindingKind: "companion_mcp",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.video_provider, "transport:companion_mcp"],
  }),
  makeSimpleAdapter({
    adapterId: "http_protocol_video",
    name: "HTTP Protocol Diffusion Video Adapter",
    bindingKind: "http_api",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.video_provider, "transport:http_api"],
  }),
  makeSimpleAdapter({
    adapterId: "cli_agent_video",
    name: "CLI Protocol Diffusion Video Adapter",
    bindingKind: "cli_agent",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.video_provider, "transport:cli_agent"],
  }),

  // Layer-1 Role Executors folded into unified resources[] pool
  makeSimpleAdapter({
    adapterId: "role_executor_codex_cli",
    name: "Codex CLI Role Executor Adapter",
    bindingKind: "cli_agent",
    defaultCommand: "codex",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.role_executor, "capability:multimodal", "capability:code_worker", "transport:cli_agent"],
  }),
  makeSimpleAdapter({
    adapterId: "role_executor_agy_cli",
    name: "Antigravity CLI Role Executor Adapter",
    bindingKind: "cli_agent",
    defaultCommand: "agy",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.role_executor, "capability:multimodal", "capability:code_worker", "transport:cli_agent"],
  }),
  makeSimpleAdapter({
    adapterId: "role_executor_claude_cli",
    name: "Claude Code CLI Role Executor Adapter",
    bindingKind: "cli_agent",
    defaultCommand: "claude",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.role_executor, "capability:multimodal", "capability:code_worker", "transport:cli_agent"],
  }),
  makeSimpleAdapter({
    adapterId: "role_executor_builtin_api",
    name: "Built-in OpenAI-Compatible API Role Executor Adapter",
    bindingKind: "http_api",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.role_executor, "capability:code_worker", "transport:http_api"],
  }),
  makeSimpleAdapter({
    adapterId: "role_executor_deterministic_local",
    name: "Deterministic Local Role Executor Adapter",
    bindingKind: "cli_agent",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.role_executor, "capability:code_worker", "transport:cli_agent"],
    alwaysReadyDetail: "In-process deterministic local role executor (zero external dependencies).",
  }),

  // Code engines & filesystem asset packs
  makeSimpleAdapter({
    adapterId: "code_engine_pkg",
    name: "Code Engine NPM Package Adapter",
    bindingKind: "npm_package",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.code_engine, "transport:npm_package"],
  }),
  makeSimpleAdapter({
    adapterId: "asset_pack_fs",
    name: "Filesystem Asset Pack Adapter",
    bindingKind: "fs_pack",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.asset_pack, "transport:fs_pack"],
  }),
];
