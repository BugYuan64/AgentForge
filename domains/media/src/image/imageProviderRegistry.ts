import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../../../platform/config/envCheck.js";
import { normalizeApiBaseUrl } from "../../../../platform/config/envLoader.js";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type { ResourceSet } from "../../../../platform/contracts/index.js";
import { callCompanionMcpTool } from "../../../../platform/mcp/companionClient.js";
import {
  buildResourceProviderFromMeta,
  buildResourceSetFromProviders,
  type CapabilityProviderProbeResult,
} from "../../../../platform/plugins/capabilityProvider.js";
import {
  buildSafeSpawnInvocation,
  sanitizeWorkerEnv,
} from "../../../../platform/workers/processUtils.js";
import {
  allImageProviders,
  collectMcpCapableResources,
  type DiffusionProviderPlugin,
  type PluginRegistryConfig,
  type ReferenceProtocolRequest,
  type ReferenceProtocolResponse,
  ReferenceProtocolResponseSchema,
} from "../shared/contracts/plugins.js";
import type {
  AppliedReference,
  DroppedReference,
  ReferenceImageInput,
} from "../shared/contracts/promptBlueprint.js";
import {
  expandMcpArgsTemplate,
  extractMcpOutputs,
  extractMcpTextOutputs,
  isVerifiedLocalMediaFile,
} from "../shared/mcpTemplateUtils.js";
import {
  buildDefaultPluginRegistry,
  resolveDiffusionEnvCredentials,
} from "../shared/pluginRegistry.js";
import { generateAgyImage } from "./agyImage.js";
import { generateCodexImage } from "./codexImage.js";

export const IMAGE_REFERENCE_RESOURCE_SET_ID = "image.generate_reference" as const;
export const IMAGE_REFERENCE_CAPABILITY = "image.generate_reference" as const;

const PROVIDER_HELP =
  "Use an enabled imageProviders entry in agentforge.plugins.json or pass an externally generated file to import_reference.";

const REFERENCE_IMAGE_MIME_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
} as const;

function detectImageExtension(
  data: Buffer,
  mimeType?: string,
): keyof typeof REFERENCE_IMAGE_MIME_TYPES | undefined {
  if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return ".png";
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return ".jpg";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    return ".webp";
  }
  switch (mimeType?.split(";", 1)[0]?.trim().toLowerCase()) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    default:
      return undefined;
  }
}

function readHeaderBytes(filename: string): Buffer {
  const fd = fs.openSync(filename, "r");
  try {
    const header = Buffer.alloc(12);
    const size = fs.readSync(fd, header);
    return header.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

function postJson(url: string, body: unknown, signal: AbortSignal, token?: string) {
  return fetch(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function resolveBinary(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) {
    return fs.statSync(trimmed, { throwIfNoEntry: false })?.isFile() ? trimmed : undefined;
  }
  return resolveCommandOnPath(trimmed);
}

export interface ImageProviderExecutionContext {
  registry: PluginRegistryConfig;
  provider: DiffusionProviderPlugin;
  request: ReferenceProtocolRequest;
}

export interface ImageProviderModule {
  readonly id: string;
  readonly kind: DiffusionProviderPlugin["kind"];
  readonly name: string;
  readonly description: string;
  readonly features?: readonly string[];
  requiredToolsFor?(provider: DiffusionProviderPlugin): string[];
  probe(
    provider: DiffusionProviderPlugin,
    registry?: PluginRegistryConfig,
    env?: NodeJS.ProcessEnv,
  ): CapabilityProviderProbeResult;
  generate(ctx: ImageProviderExecutionContext): Promise<ReferenceProtocolResponse>;
}

export const externalBrainImageModule: ImageProviderModule = {
  id: "external-brain-image-gen",
  kind: "external_brain_agent",
  name: "External Brain Image Agent",
  description: "Delegates reference generation to the active External Brain's native image agent.",
  features: ["delegation", "zero_local_deps"],
  requiredToolsFor: () => [],
  probe(provider): CapabilityProviderProbeResult {
    return {
      providerId: provider.id,
      available: true,
      status: "ready",
      detail: "Delegates to external Brain built-in image agent (no local binary required).",
    };
  },
  async generate({ provider }) {
    throw new Error(
      `Provider '${provider.id}' requires delegation. Use executeReferenceGenerationNode or import_reference.`,
    );
  },
};

export const externalAgentImportModule: ImageProviderModule = {
  id: "external-agent-import",
  kind: "external_agent_import",
  name: "External Agent Import",
  description: "Imports an externally authored reference plate from disk.",
  features: ["delegation", "import"],
  requiredToolsFor: () => [],
  probe(provider): CapabilityProviderProbeResult {
    return {
      providerId: provider.id,
      available: true,
      status: "ready",
      detail: "Imports user/agent-supplied reference images via import_reference.",
    };
  },
  async generate({ provider }) {
    throw new Error(
      `Provider '${provider.id}' requires delegation. Use executeReferenceGenerationNode or import_reference.`,
    );
  },
};

export const agyCliImageModule: ImageProviderModule = {
  id: "agy-image",
  kind: "agy_cli",
  name: "Antigravity CLI Image Generator",
  description:
    "Generates image plates through Antigravity CLI with structured rate-limit/quota reporting.",
  features: ["cli", "multimodal_references", "structured_quota_errors"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const cmd = provider.command?.trim() || "agy";
    const resolved = resolveBinary(cmd);
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `agy CLI resolved at ${resolved}`
        : `agy CLI command '${cmd}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    return generateAgyImage(provider, request);
  },
};

export const codexCliImageModule: ImageProviderModule = {
  id: "codex-image",
  kind: "codex_cli",
  name: "Codex CLI Image Generator",
  description: "Generates image plates through an isolated Codex CLI Zero-MCP profile.",
  features: ["cli", "zero_mcp_isolated", "multimodal_references"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const cmd = provider.command?.trim() || "codex";
    const resolved = resolveBinary(cmd);
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `codex CLI resolved at ${resolved}`
        : `codex CLI command '${cmd}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    return generateCodexImage(provider, request);
  },
};

export const mcpToolImageModule: ImageProviderModule = {
  id: "comfyui-mcp",
  kind: "mcp_tool",
  name: "MCP Tool Image Generator",
  description:
    "Invokes an internalized stdio or HTTP companion MCP image tool via platform companionClient.",
  features: ["mcp", "stdio", "http", "workflow"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider, registry): CapabilityProviderProbeResult {
    const mcp = provider.transport
      ? provider
      : provider.mcpServerId && registry
        ? collectMcpCapableResources(registry).find((s) => s.id === provider.mcpServerId)
        : undefined;
    if (!mcp?.transport) {
      return {
        providerId: provider.id,
        available: false,
        status: "blocked",
        detail: `No transport configured for MCP image provider '${provider.id}'.`,
        missingTools: [provider.id],
      };
    }
    if (mcp.transport === "http") {
      const ok = Boolean(mcp.url && /^https?:\/\//i.test(mcp.url));
      return {
        providerId: provider.id,
        available: ok,
        status: ok ? "ready" : "blocked",
        resolvedCommand: mcp.url,
        detail: ok
          ? `HTTP companion MCP endpoint configured (${mcp.url}).`
          : `Missing or invalid HTTP URL for MCP image provider '${provider.id}'.`,
        missingTools: ok ? undefined : [provider.id],
      };
    }
    const cmd = mcp.command?.trim() || "";
    const resolved = cmd ? resolveBinary(cmd) : undefined;
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `Stdio MCP command '${cmd}' resolved at ${resolved}.`
        : `Stdio MCP command '${cmd || "(unset)"}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ registry, provider, request }) {
    const mcp = provider.transport
      ? provider
      : provider.mcpServerId
        ? collectMcpCapableResources(registry).find((server) => server.id === provider.mcpServerId)
        : undefined;
    if (!mcp?.transport) {
      throw new Error(
        `Configure an embedded MCP transport or an existing mcpServerId for '${provider.id}'.`,
      );
    }
    if (mcp.enabled !== true) {
      throw new ResourceDisabledError(
        "sourcePool" in mcp ? mcp.sourcePool : "imageProviders",
        mcp.id,
      );
    }
    if (!provider.mcpToolName?.trim()) throw new Error(`Missing mcpToolName for '${provider.id}'.`);

    const primaryReferencePath =
      request.referenceImages?.find((entry) => entry.role === "edit_target")?.sourcePath ??
      request.referenceImages?.[0]?.sourcePath;
    const toolArgs = expandMcpArgsTemplate(provider.mcpArgsTemplate ?? { prompt: "{{prompt}}" }, {
      prompt: request.prompt,
      negativePrompt: request.negativePrompt,
      width: request.width,
      height: request.height,
      outputPath: request.outputPath,
      seed: request.seed,
      model: request.model,
      shotId: request.shotId,
      projectId: request.projectId,
      referenceImages: request.referenceImages ?? [],
      primaryReferencePath,
    });

    const result = await callCompanionMcpTool(
      {
        id: mcp.id,
        pool: "sourcePool" in mcp ? mcp.sourcePool : "imageProviders",
        enabled: true,
        transport: mcp.transport,
        command: mcp.command,
        args: mcp.args ?? [],
        url: mcp.url,
        env: mcp.env,
        passEnv: mcp.passEnv,
        timeoutSec: provider.timeoutSec,
      },
      provider.mcpToolName,
      toolArgs,
      { clientName: "videocreator-diffusion-client", bypassEnableCheck: true },
    );
    const snippet = result.text.slice(0, 400) || "(no text returned)";
    const label = `MCP diffusion tool '${mcp.id}/${provider.mcpToolName}'`;
    if (result.isError) throw new Error(`${label} failed: ${snippet}`);

    const { outputPath, mediaKind, model } = request;
    const fileResponse = () =>
      ReferenceProtocolResponseSchema.parse({ ok: true, outputPath, model });
    if (isVerifiedLocalMediaFile(outputPath, mediaKind)) return fileResponse();

    const imageBlock = result.content.find(
      (block) => block.type === "image" && typeof block.data === "string",
    );
    if (mediaKind === "image" && imageBlock && typeof imageBlock.data === "string") {
      return ReferenceProtocolResponseSchema.parse({
        ok: true,
        imageBase64: imageBlock.data,
        mimeType: typeof imageBlock.mimeType === "string" ? imageBlock.mimeType : undefined,
        model,
      });
    }
    const textBlocks = result.content
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string);
    for (const outputs of [
      extractMcpOutputs(result.structuredContent),
      ...textBlocks.map(extractMcpTextOutputs),
    ]) {
      for (const candidate of outputs) {
        if ("imageBase64" in candidate) {
          if (mediaKind !== "image") continue;
          return ReferenceProtocolResponseSchema.parse({ ok: true, ...candidate, model });
        }
        if (!isVerifiedLocalMediaFile(candidate.file, mediaKind)) continue;
        fs.copyFileSync(candidate.file, outputPath, fs.constants.COPYFILE_EXCL);
        return fileResponse();
      }
    }
    throw new Error(
      `${label} returned no usable ${mediaKind}. Check that the workflow is installed and running and returns a local file or image. Response: ${snippet}`,
    );
  },
};

export const openaiCompatibleImageModule: ImageProviderModule = {
  id: "openai-compatible-image",
  kind: "openai_compatible_image",
  name: "OpenAI-Compatible Image API",
  description: "Generates or edits images via an OpenAI-compatible HTTP images endpoint.",
  features: ["http", "cloud", "edits"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const { baseUrl, apiKey, model } = resolveDiffusionEnvCredentials(provider);
    const ok = Boolean(baseUrl && apiKey && (model || provider.defaultModel));
    return {
      providerId: provider.id,
      available: ok,
      status: ok ? "ready" : "blocked",
      detail: ok
        ? `OpenAI-compatible image endpoint configured (${provider.baseUrlEnv ?? "default"}).`
        : `Missing base URL, API key, or model env for '${provider.id}'.`,
      missingTools: ok ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    if (request.mediaKind === "video") {
      throw new Error(`Provider '${provider.id}' does not support video.`);
    }
    const { baseUrl, apiKey } = resolveDiffusionEnvCredentials(provider);
    if (!baseUrl || !apiKey || !request.model) {
      throw new Error(
        `Set the diffusion base URL, API key and model for '${provider.id}'. ${PROVIDER_HELP}`,
      );
    }
    const signal = AbortSignal.timeout(provider.timeoutSec * 1000);
    const { width, height, prompt, model } = request;
    const size =
      typeof request.extra?.size === "string"
        ? request.extra.size
        : width === height
          ? "1024x1024"
          : width > height
            ? "1536x1024"
            : "1024x1536";
    const base = normalizeApiBaseUrl(baseUrl.replace(/\/chat\/completions\/*$/i, ""));
    const suppliedReferences = request.referenceImages ?? [];
    const legacyPath = request.extra?.referenceImagePath;
    const primaryIndex = Math.max(
      0,
      suppliedReferences.findIndex((entry) => entry.role === "edit_target"),
    );
    const primaryEntry = suppliedReferences[primaryIndex];
    const orderedCandidates: Array<{ path: string; entry?: ReferenceImageInput }> = [
      ...(primaryEntry?.sourcePath ? [{ path: primaryEntry.sourcePath, entry: primaryEntry }] : []),
      ...suppliedReferences
        .filter((_, index) => index !== primaryIndex)
        .filter((entry) => Boolean(entry.sourcePath))
        .map((entry) => ({ path: entry.sourcePath!, entry })),
      ...(typeof legacyPath === "string" && legacyPath.trim() ? [{ path: legacyPath.trim() }] : []),
    ];
    const validCandidates = orderedCandidates.flatMap((candidate) => {
      if (candidate.path.includes("\0") || /^[\\/]{2}/.test(candidate.path)) return [];
      const resolvedPath = path.resolve(candidate.path);
      if (!fs.lstatSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) return [];
      const ext = detectImageExtension(readHeaderBytes(resolvedPath));
      return ext ? [{ ...candidate, resolvedPath, ext }] : [];
    });
    const primary = validCandidates[0];
    const referencePath = primary?.resolvedPath;
    const referenceExt = primary?.ext;
    const appliedReferences: AppliedReference[] = primary
      ? [
          {
            role: primary.entry?.role ?? "style_reference",
            resolvedPath: primary.resolvedPath,
            ...(primary.entry?.label ? { label: primary.entry.label } : {}),
            ...(primary.entry?.gridCell ? { gridCell: primary.entry.gridCell } : {}),
          },
        ]
      : [];
    const droppedReferences: DroppedReference[] = validCandidates.slice(1).map((candidate) => ({
      role: candidate.entry?.role ?? "style_reference",
      ...(candidate.entry?.label ? { label: candidate.entry.label } : {}),
      reason: "openai_compatible_image /images/edits accepts a single primary image",
    }));

    let response: Response;
    if (referencePath && referenceExt) {
      const form = new FormData();
      form.append("model", model);
      form.append("prompt", prompt);
      form.append("size", size);
      const image = new Blob([new Uint8Array(fs.readFileSync(referencePath))], {
        type: REFERENCE_IMAGE_MIME_TYPES[referenceExt],
      });
      form.append("image", image, `${path.parse(referencePath).name}${referenceExt}`);
      response = await fetch(`${base}/images/edits`, {
        method: "POST",
        signal,
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      });
    } else {
      const endpoint = `${base}/images/generations`;
      const body = { model, prompt, n: 1, size };
      response = await postJson(endpoint, { ...body, response_format: "b64_json" }, signal, apiKey);
      if (response.status === 400) {
        await response.body?.cancel();
        response = await postJson(endpoint, body, signal, apiKey);
      }
    }
    if (!response.ok) {
      throw new Error(
        `Image ${referenceExt ? "edit" : "generation"} failed (HTTP ${response.status})`,
      );
    }
    const json = (await response.json()) as {
      data?: { b64_json?: string; url?: string; revised_prompt?: string }[];
    };
    const image = json.data?.[0];
    let mimeType: string | undefined;
    if (!image?.b64_json) {
      if (!image?.url || !/^https?:\/\//i.test(image.url)) {
        throw new Error("Missing image b64_json or HTTP(S) URL");
      }
      const download = await fetch(image.url, { signal });
      if (!download.ok) throw new Error(`Image download failed (HTTP ${download.status})`);
      mimeType = download.headers.get("content-type") ?? undefined;
      fs.writeFileSync(request.outputPath, Buffer.from(await download.arrayBuffer()), {
        flag: "wx",
      });
    }
    return ReferenceProtocolResponseSchema.parse({
      ok: true,
      model,
      imageBase64: image.b64_json || undefined,
      mimeType,
      revisedPrompt: image.revised_prompt,
      metadata: { appliedReferences, droppedReferences },
    });
  },
};

export const httpProtocolImageModule: ImageProviderModule = {
  id: "http-protocol-image",
  kind: "http_protocol",
  name: "HTTP Reference Protocol Provider",
  description: "Calls a generic videocreator.reference.v1 JSON HTTP endpoint.",
  features: ["http", "protocol_v1"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const ok = Boolean(provider.endpointUrl?.trim() && /^https?:\/\//i.test(provider.endpointUrl));
    return {
      providerId: provider.id,
      available: ok,
      status: ok ? "ready" : "blocked",
      resolvedCommand: provider.endpointUrl,
      detail: ok
        ? `HTTP reference protocol endpoint configured (${provider.endpointUrl}).`
        : `Missing or invalid endpointUrl for '${provider.id}'.`,
      missingTools: ok ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    if (!provider.endpointUrl?.trim()) {
      throw new Error(`Missing endpointUrl for '${provider.id}'. ${PROVIDER_HELP}`);
    }
    const signal = AbortSignal.timeout(provider.timeoutSec * 1000);
    const token =
      provider.apiKeyEnv && process.env[provider.apiKeyEnv]?.trim()
        ? resolveDiffusionEnvCredentials(provider).apiKey
        : undefined;
    const response = await postJson(provider.endpointUrl, request, signal, token);
    if (!response.ok) {
      throw new Error(`HTTP provider '${provider.id}' failed (HTTP ${response.status})`);
    }
    return ReferenceProtocolResponseSchema.parse(await response.json());
  },
};

export const cliAgentImageModule: ImageProviderModule = {
  id: "cli-agent-image",
  kind: "cli_agent",
  name: "CLI Reference Agent Provider",
  description: "Executes a stdin/stdout JSON CLI following videocreator.reference.v1.",
  features: ["cli", "protocol_v1"],
  requiredToolsFor: (provider) => [provider.id],
  probe(provider): CapabilityProviderProbeResult {
    const cmd = provider.command?.trim() || "";
    const resolved = cmd ? resolveBinary(cmd) : undefined;
    return {
      providerId: provider.id,
      available: Boolean(resolved),
      status: resolved ? "ready" : "blocked",
      resolvedCommand: resolved,
      detail: resolved
        ? `CLI image agent '${cmd}' resolved at ${resolved}.`
        : `CLI image agent '${cmd || "(unset)"}' not found on PATH.`,
      missingTools: resolved ? undefined : [provider.id],
    };
  },
  async generate({ provider, request }) {
    const command = provider.command?.trim();
    if (!command) throw new Error(`Missing CLI command for '${provider.id}'. ${PROVIDER_HELP}`);
    const input = JSON.stringify(request);
    const invocation = buildSafeSpawnInvocation(command, provider.args);
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        invocation.command,
        invocation.args,
        {
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          env: sanitizeWorkerEnv(provider.env, {
            passEnv: [
              ...(provider.passEnv ?? []),
              ...(provider.apiKeyEnv ? [provider.apiKeyEnv] : []),
            ],
          }),
          timeout: provider.timeoutSec * 1000,
          maxBuffer: 64 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, output) => {
          if (error) {
            reject(
              new Error(
                `CLI provider '${provider.id}' failed (${error.killed ? "timeout or killed" : error.code})`,
              ),
            );
          } else {
            resolve(output);
          }
        },
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(`${input}\n`);
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error(`CLI provider '${provider.id}' returned invalid JSON`);
    }
    return ReferenceProtocolResponseSchema.parse(parsed);
  },
};

export class ImageProviderRegistry {
  private readonly byId = new Map<string, ImageProviderModule>();
  private readonly byKind = new Map<DiffusionProviderPlugin["kind"], ImageProviderModule>();

  register(module: ImageProviderModule, options: { asKindFallback?: boolean } = {}): void {
    this.byId.set(module.id, module);
    if (options.asKindFallback || !this.byKind.has(module.kind)) {
      this.byKind.set(module.kind, module);
    }
  }

  get(id: string): ImageProviderModule | undefined {
    return this.byId.get(id);
  }

  resolveForProvider(provider: DiffusionProviderPlugin): ImageProviderModule {
    const exact = this.byId.get(provider.id);
    if (exact) return exact;
    const fallback = this.byKind.get(provider.kind);
    if (fallback) return fallback;
    throw new Error(
      `No ImageProviderModule registered for provider '${provider.id}' (kind '${provider.kind}').`,
    );
  }

  list(): ImageProviderModule[] {
    return [...this.byId.values()];
  }

  requiredToolsFor(provider: DiffusionProviderPlugin): string[] {
    const mod = this.byId.get(provider.id) ?? this.byKind.get(provider.kind);
    if (mod?.requiredToolsFor) return mod.requiredToolsFor(provider);
    return provider.kind === "external_brain_agent" || provider.kind === "external_agent_import"
      ? []
      : [provider.id];
  }

  probeProvider(
    provider: DiffusionProviderPlugin,
    registry?: PluginRegistryConfig,
    env: NodeJS.ProcessEnv = process.env,
  ): CapabilityProviderProbeResult {
    if (!provider.enabled || isToolDisabled(provider.id)) {
      return {
        providerId: provider.id,
        available: false,
        status: "disabled",
        detail: `Image provider '${provider.id}' is disabled (enabled=false).`,
      };
    }
    try {
      return this.resolveForProvider(provider).probe(provider, registry, env);
    } catch (error) {
      return {
        providerId: provider.id,
        available: false,
        status: "blocked",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async execute(
    registry: PluginRegistryConfig,
    provider: DiffusionProviderPlugin,
    request: ReferenceProtocolRequest,
  ): Promise<ReferenceProtocolResponse> {
    if (!provider.enabled || isToolDisabled(provider.id)) {
      throw new ResourceDisabledError("imageProviders", provider.id);
    }
    return this.resolveForProvider(provider).generate({ registry, provider, request });
  }

  toResourceSet(config?: PluginRegistryConfig): ResourceSet {
    const effectiveConfig = config ?? buildDefaultPluginRegistry(".");
    const providers = allImageProviders(effectiveConfig).map((entry, index) => {
      const requiredTools = this.requiredToolsFor(entry);
      const mod = this.byId.get(entry.id) ?? this.byKind.get(entry.kind);
      return buildResourceProviderFromMeta(
        {
          id: entry.id,
          domain: "media",
          pool: "imageProviders",
          resourceSetId: IMAGE_REFERENCE_RESOURCE_SET_ID,
          adapterId: "video",
          name: entry.name,
          description:
            entry.purpose?.trim() ||
            entry.notes?.trim() ||
            `Reference image generation via '${entry.id}'.`,
          features: [
            ...new Set([
              "image",
              "reference",
              entry.kind,
              ...entry.mediaKinds,
              ...(mod?.features ?? []),
            ]),
          ],
          outputKinds: entry.mediaKinds.includes("video")
            ? ["image_png", "video_clip"]
            : ["image_png"],
          requiredTools,
          priority: entry.isDefault ? 120 : Math.max(10, 100 - index * 5),
          estimatedCost: entry.kind === "mcp_tool" ? "medium" : "low",
          toolId: entry.id,
          notes: entry.notes,
        },
        entry.enabled,
      );
    });
    return buildResourceSetFromProviders({
      id: IMAGE_REFERENCE_RESOURCE_SET_ID,
      name: "Reference image generation",
      description:
        "Independent image generation providers from imageProviders with explicit per-provider enabled governance.",
      capability: IMAGE_REFERENCE_CAPABILITY,
      workspaceKind: "video",
      providers,
    });
  }
}

export function createDefaultImageProviderRegistry(): ImageProviderRegistry {
  const registry = new ImageProviderRegistry();
  registry.register(externalBrainImageModule, { asKindFallback: true });
  registry.register(externalAgentImportModule, { asKindFallback: true });
  registry.register(agyCliImageModule, { asKindFallback: true });
  registry.register(codexCliImageModule, { asKindFallback: true });
  registry.register(mcpToolImageModule, { asKindFallback: true });
  registry.register(openaiCompatibleImageModule, { asKindFallback: true });
  registry.register(httpProtocolImageModule, { asKindFallback: true });
  registry.register(cliAgentImageModule, { asKindFallback: true });
  return registry;
}

export const defaultImageProviderRegistry = createDefaultImageProviderRegistry();
