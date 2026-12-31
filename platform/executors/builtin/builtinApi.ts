import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  inferModelFamily,
  type PlatformExecutorModelCatalog,
  type PlatformModelCatalogEntry,
} from "../../contracts/expertSlots.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import {
  type ExecutorPluginProbeContext,
  extractJsonObject,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
  type RoleExecutorRuntimeDef,
} from "../plugin.js";

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function targetsAnthropic(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    const { hostname } = new URL(baseUrl);
    return hostname === "anthropic.com" || hostname.endsWith(".anthropic.com");
  } catch {
    return false;
  }
}

export function resolveWorkerApiCredentials(
  def: Pick<RoleExecutorRuntimeDef, "apiBaseUrl" | "apiKeyEnv">,
  env: NodeJS.ProcessEnv = process.env,
): {
  envName?: string;
  key?: string;
  baseUrl: string;
  anthropic: boolean;
} {
  const configuredKeyEnv = def.apiKeyEnv?.trim();
  const baseOverride =
    def.apiBaseUrl?.trim() ||
    env.AGENTFORGE_API_BASE_URL?.trim() ||
    env.VIDEOCREATOR_API_BASE_URL?.trim();
  const useAnthropicKey =
    configuredKeyEnv === "ANTHROPIC_API_KEY" ||
    targetsAnthropic(baseOverride || env.OPENAI_BASE_URL);
  const candidates = [
    ...(configuredKeyEnv ? [configuredKeyEnv] : []),
    "AGENTFORGE_API_KEY",
    "VIDEOCREATOR_API_KEY",
    ...(useAnthropicKey ? [] : ["OPENAI_API_KEY"]),
    "ANTHROPIC_API_KEY",
  ];
  let envName: string | undefined;
  let key: string | undefined;
  for (const name of candidates) {
    const val = env[name]?.trim();
    if (val) {
      envName = name;
      key = val;
      break;
    }
  }
  const anthropicKey = envName === "ANTHROPIC_API_KEY" || configuredKeyEnv === "ANTHROPIC_API_KEY";
  const baseUrl = normalizeBaseUrl(
    baseOverride ||
      (anthropicKey
        ? "https://api.anthropic.com/v1"
        : env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1"),
  );
  return { envName, key, baseUrl, anthropic: anthropicKey || targetsAnthropic(baseUrl) };
}

export function resolveWorkerApiDefaultModel(
  anthropic: boolean,
  env: NodeJS.ProcessEnv = process.env,
): { model: string; source: "env" | "builtin" } {
  const model =
    normalizeExecutorModel(env.VIDEOCREATOR_API_MODEL) ??
    normalizeExecutorModel(env.AGENTFORGE_API_MODEL) ??
    normalizeExecutorModel(env.OPENAI_MODEL);
  return model
    ? { model, source: "env" }
    : { model: anthropic ? "claude-sonnet-4-6" : "gpt-4o-mini", source: "builtin" };
}

function apiAuthHeaders(key: string, anthropic: boolean): Record<string, string> {
  return anthropic
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { Authorization: `Bearer ${key}` };
}

function openAiReasoningEffort(model: string, effort?: string): string | undefined {
  const normalized = normalizeExecutorEffort(effort);
  const slug = model.toLowerCase();
  if (
    !normalized ||
    !/^(?:gpt-5|o1|o3|o4-mini)(?:[.-]|$)/.test(slug) ||
    /(?:-chat-latest$|^o1-(?:mini|preview)(?:-|$))/.test(slug)
  ) {
    return undefined;
  }
  return normalized === "max" || normalized === "ultra" || normalized === "xhigh"
    ? "high"
    : normalized;
}

export function postWorkerApiCompletion(input: {
  baseUrl: string;
  key: string;
  anthropic: boolean;
  model: string;
  prompt: string;
  images?: Array<{ mime: string; b64: string }>;
  effort?: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const { anthropic, model, prompt, images = [] } = input;
  const text = { type: "text", text: prompt };
  const content = anthropic
    ? [
        text,
        ...images.map(({ mime, b64 }) => ({
          type: "image",
          source: { type: "base64", media_type: mime, data: b64 },
        })),
      ]
    : images.length
      ? [
          text,
          ...images.map(({ mime, b64 }) => ({
            type: "image_url",
            image_url: { url: `data:${mime};base64,${b64}` },
          })),
        ]
      : prompt;
  const reasoningEffort = anthropic ? undefined : openAiReasoningEffort(model, input.effort);
  const body = {
    model,
    ...(anthropic
      ? { max_tokens: 4096 }
      : { response_format: { type: "json_object" }, reasoning_effort: reasoningEffort }),
    messages: [{ role: "user", content }],
  };
  const endpoint = anthropic ? "messages" : "chat/completions";
  return fetch(`${input.baseUrl}/${endpoint}`, {
    method: "POST",
    headers: { ...apiAuthHeaders(input.key, anthropic), "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: input.signal,
  });
}

function imageMime(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return undefined;
}

function extractUsage(usage: unknown) {
  const obj =
    usage && typeof usage === "object" && !Array.isArray(usage)
      ? (usage as Record<string, unknown>)
      : undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  const promptDetails =
    obj?.prompt_tokens_details && typeof obj.prompt_tokens_details === "object"
      ? (obj.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const completionDetails =
    obj?.completion_tokens_details && typeof obj.completion_tokens_details === "object"
      ? (obj.completion_tokens_details as Record<string, unknown>)
      : undefined;
  return {
    inputTokens: num(obj?.prompt_tokens ?? obj?.input_tokens),
    cachedInputTokens: num(promptDetails?.cached_tokens ?? obj?.cache_read_input_tokens),
    outputTokens: num(obj?.completion_tokens ?? obj?.output_tokens),
    reasoningTokens: num(completionDetails?.reasoning_tokens ?? obj?.reasoning_tokens),
  };
}

export async function readWorkerApiCompletion(response: Response, anthropic: boolean) {
  const payload = (await response.json()) as {
    content?: Array<{ type?: string; text?: string }>;
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: unknown;
  };
  const content = anthropic
    ? (payload.content ?? [])
        .flatMap((part) =>
          part.type === "text" && typeof part.text === "string" ? [part.text.trim()] : [],
        )
        .join("\n")
        .trim()
    : payload.choices?.[0]?.message?.content;
  return { content, tokenUsage: extractUsage(payload.usage) };
}

/** Infer image input support when the provider supplies no capability metadata. */
export function supportsModelImages(modelId: string): boolean {
  const slug = modelId.toLowerCase().split("/").at(-1) ?? "";
  if (
    /(?:^|[-_])(?:embeddings?|tts|transcribe|realtime|audio|imagen|dall-e)(?:[-_]|$)/.test(slug) ||
    /^(?:o1-(?:mini|preview)|o3-mini|claude-(?:instant|[12](?:[.-]|$)))/.test(slug)
  ) {
    return false;
  }
  return (
    /^(?:gpt-4(?:o|\.[15]|-turbo|-vision)|gpt-5|o1|o3|o4-mini|codex-mini)(?:[.-]|$)/.test(slug) ||
    /^(?:claude-)?(?:opus|sonnet|haiku)(?:[-.]|$)|^claude-[34](?:[-.]|$)/.test(slug) ||
    /^(?:auto-)?gemini-(?:1\.5|[2-9])(?:[.-]|$)/.test(slug) ||
    /(?:^|[-_])(?:vision|vl|neon|carbon|helium|hydrogen)(?:[-_]|$)/.test(slug)
  );
}

const KIND = "builtin_api";

function readApiModels(payload: unknown): PlatformModelCatalogEntry[] {
  const data = (payload as { data?: unknown } | null)?.data;
  const models = new Map<string, PlatformModelCatalogEntry>();
  if (!Array.isArray(data)) return [];
  for (const raw of data) {
    const id = typeof raw?.id === "string" ? normalizeExecutorModel(raw.id) : undefined;
    if (!id || id.length > 160) continue;
    const displayName = typeof raw.display_name === "string" ? raw.display_name.trim() : undefined;
    const modalities = raw.input_modalities ?? raw.architecture?.input_modalities;
    const supportsImages = raw.supports_multimodal ?? raw.supportsMultimodal;
    models.set(id, {
      id,
      displayName: displayName && displayName.length <= 200 ? displayName : undefined,
      modelFamily: inferModelFamily(id, KIND),
      supportsMultimodal:
        typeof supportsImages === "boolean"
          ? supportsImages
          : Array.isArray(modalities)
            ? modalities.includes("image")
            : supportsModelImages(id),
    });
  }
  return [...models.values()];
}

async function inspectApiModels(def: RoleExecutorRuntimeDef, ctx?: ExecutorPluginProbeContext) {
  const creds = resolveWorkerApiCredentials(def, ctx?.env);
  const configuredModel = normalizeExecutorModel(def.currentModel ?? def.model);
  const configuredEffort = normalizeExecutorEffort(def.currentEffort ?? def.effort);
  const fallback = resolveWorkerApiDefaultModel(creds.anthropic, ctx?.env);
  const defaultModel = configuredModel ?? fallback.model;
  const catalog: PlatformExecutorModelCatalog = {
    executorId: def.id,
    kind: KIND,
    available: Boolean(creds.key),
    defaultModel,
    defaultModelSource: configuredModel ? undefined : fallback.source,
    defaultEffort: configuredEffort ?? "default",
    defaultEffortSource: configuredEffort ? undefined : "builtin",
    models: [defaultModel].map((id) => ({
      id,
      modelFamily: inferModelFamily(id, KIND),
      supportsMultimodal: supportsModelImages(id),
    })),
  };
  if (!creds.key) {
    catalog.unavailableReason = `API key missing (${def.apiKeyEnv ?? "AGENTFORGE_API_KEY / VIDEOCREATOR_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY"}).`;
  } else if (ctx?.probeMode === "live" || ctx?.forceRefresh) {
    try {
      const timeoutMs = Math.min(ctx.timeoutMs ?? 4_000, 4_000);
      const response = await fetch(`${creds.baseUrl}/models`, {
        method: "GET",
        headers: apiAuthHeaders(creds.key, creds.anthropic),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        const liveModels = readApiModels(await response.json());
        if (liveModels.length > 0) catalog.models = liveModels;
      } else if (response.status === 401 || response.status === 403) {
        catalog.available = false;
        catalog.unavailableReason = `API model catalog rejected the configured credentials (HTTP ${response.status}).`;
      }
    } catch {
      // A network failure or unsupported catalog endpoint leaves the configured model usable.
    }
  }
  return { catalog, keyEnv: creds.envName };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function writeApiStagedFiles(workDir: string, stagedFiles: unknown): string[] {
  if (!workDir?.trim()) throw new Error("stagedFiles requires a worker directory.");
  let entries: unknown[];
  if (Array.isArray(stagedFiles)) {
    entries = stagedFiles;
  } else if (isPlainRecord(stagedFiles)) {
    entries = Object.entries(stagedFiles).map(([filePath, content]) => ({
      path: filePath,
      content,
    }));
  } else {
    throw new Error(
      "stagedFiles must be an array of path/content objects or a path-to-content map.",
    );
  }

  const outputDir = resolveContainedPlatformPath(path.resolve(workDir), "output");
  // Validate the entire response before creating any files.
  const files = entries.map((entry) => {
    if (
      !isPlainRecord(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.content !== "string"
    ) {
      throw new Error("Each staged file must have a string path and content.");
    }
    if (entry.path.trim().split(/[/\\]/).includes("..")) {
      throw new Error(`Path traversal rejected: ${entry.path}`);
    }
    return { target: resolveContainedPlatformPath(outputDir, entry.path), content: entry.content };
  });

  for (const { target, content } of files) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Replace the destination atomically so existing links cannot redirect the write.
    const temporary = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
    const fd = fs.openSync(temporary, "wx");
    try {
      try {
        fs.writeFileSync(fd, content, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  return files.map(({ target }) => target);
}

export const builtinApiExecutorPlugin = {
  kind: KIND,
  supportsMultimodal: true,
  supportsZeroMcp: true,
  supportsStructuredJson: true,
  supportsShell: false,

  async executeDirect(req) {
    const creds = resolveWorkerApiCredentials(req.def);
    if (!creds.key) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr:
          "Missing API key (set AGENTFORGE_API_KEY, VIDEOCREATOR_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY).",
        error: "API key missing for builtin_api executor.",
      };
    }
    const model =
      normalizeExecutorModel(req.model ?? req.def.currentModel ?? req.def.model) ??
      resolveWorkerApiDefaultModel(creds.anthropic).model;

    const rawImages: Array<{ mime: string; b64: string }> = [];
    for (const rawPath of req.attachments ?? []) {
      const resolved = path.resolve(rawPath);
      const mime = imageMime(resolved);
      if (!mime || !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
      rawImages.push({ mime, b64: fs.readFileSync(resolved).toString("base64") });
    }

    const response = await postWorkerApiCompletion({
      ...creds,
      key: creds.key,
      model,
      prompt: req.prompt,
      images: rawImages,
      effort: req.effort ?? req.def.currentEffort ?? req.def.effort,
      signal: req.signal,
    });
    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      const detail = `HTTP ${response.status} ${errBody.slice(0, 400)}`.trim();
      const operation = creds.anthropic ? "Anthropic messages" : "completion";
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: detail,
        error: `builtin_api ${operation} failed (${detail})`,
      };
    }

    const { content, tokenUsage } = await readWorkerApiCompletion(response, creds.anthropic);
    const text = typeof content === "string" ? content.trim() : JSON.stringify(content ?? {});
    const json = typeof content === "string" ? extractJsonObject(text) : content;
    let stagedFilePaths: string[] | undefined;
    if (isPlainRecord(json) && Object.hasOwn(json, "stagedFiles")) {
      try {
        stagedFilePaths = writeApiStagedFiles(req.workDir, json.stagedFiles);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false, exitCode: 1, stdout: text, stderr: detail, error: detail, tokenUsage };
      }
    }
    return {
      ok: true,
      exitCode: 0,
      stdout: text,
      text,
      json,
      ...(stagedFilePaths ? { stagedFilePaths } : {}),
      tokenUsage,
    };
  },

  parseOutput({ stdout }) {
    const trimmed = stdout.trim();
    return { text: trimmed, json: extractJsonObject(trimmed), rawStdout: stdout };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  async listModels(def, ctx) {
    return (await inspectApiModels(def, ctx)).catalog;
  },

  async validateModel(def, modelId, ctx) {
    const { catalog } = await inspectApiModels(def, ctx);
    const availableModels = catalog.models.map((model) => model.id);
    const requested = normalizeExecutorModel(modelId);
    if (!catalog.available || !requested) {
      return {
        ok: false,
        supportsMultimodal: false,
        detail:
          catalog.unavailableReason ??
          "Target model ID must be non-empty and different from 'inherit'.",
        availableModels,
      };
    }
    const matched =
      catalog.models.find((model) => model.id === requested) ??
      catalog.models.find((model) => model.displayName === requested);
    const normalizedModel = matched?.id ?? requested;
    return {
      ok: true,
      normalizedModel,
      normalizedEffort: normalizeExecutorEffort(catalog.defaultEffort),
      modelFamily: matched?.modelFamily ?? inferModelFamily(normalizedModel, KIND),
      supportsMultimodal: matched?.supportsMultimodal ?? supportsModelImages(normalizedModel),
      detail: `Model '${normalizedModel}' accepted by the configured API executor.`,
      availableModels,
    };
  },

  async probe(def, ctx) {
    const { catalog, keyEnv } = await inspectApiModels(def, ctx);
    return {
      available: catalog.available,
      status: catalog.available ? "ready" : "blocked",
      detail:
        catalog.unavailableReason ?? `API key configured via ${keyEnv} (${catalog.defaultModel}).`,
      effectiveModel: catalog.defaultModel,
      effectiveModelSource: catalog.defaultModelSource ?? "plugin_config",
      effectiveEffort: catalog.defaultEffort,
      effectiveEffortSource: catalog.defaultEffortSource ?? "plugin_config",
      availableModels: catalog.models.map((model) => model.id),
      fallbackHint: catalog.available
        ? undefined
        : "Set API key in .env or switch to an available CLI executor.",
    };
  },
} satisfies RoleExecutorPlugin;
