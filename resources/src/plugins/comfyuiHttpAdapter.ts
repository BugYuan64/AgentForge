import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isToolDisabled, ResourceDisabledError } from "../../../platform/config/runtimeContext.js";
import { sha256Buffer } from "../../../platform/core/hash.js";
import { sharedFetch } from "../../../platform/core/httpResilience.js";
import { atomicWritePlatformFile } from "../../../platform/core/paths.js";
import type { ToolInvokeResult } from "../../../platform/plugins/toolDriver.js";
import {
  defaultComputeBackendRegistry,
  resolveResourceComputeMounts,
  resolveResourceComputeTarget,
  withComputeSession,
} from "../../../platform/resources/computeSession.js";
import {
  type ComputeMode,
  type ComputeSession,
  type ComputeSessionEndpoint,
  RESOURCE_CATEGORY_TAGS,
  type ResolvedComputeMount,
  type ResourceAdapterPlugin,
  type ServiceBlueprint,
  type UnifiedResourceRegistryFile,
} from "../../../platform/resources/contracts.js";
import { loadUnifiedResourceRegistry } from "../../../platform/resources/storage.js";
import { BUILTIN_COMPUTE_BACKENDS } from "./computeAdapters.js";

export const COMFYUI_HTTP_ADAPTER_ID = "comfyui_http";
export const COMFYUI_HTTP_PROVIDER_ID = "comfyui-http";
export const COMFYUI_DEFAULT_BLUEPRINT: ServiceBlueprint = {
  serviceId: "comfyui",
  port: 8188,
  healthPath: "/system_stats",
  mounts: [],
};

export const COMFYUI_DRAFT_FINAL_PROFILES = {
  draft: { steps: 12, width: 768, height: 432 },
  final: { steps: 28, width: 1280, height: 720 },
} as const;

type ComfyProfile = keyof typeof COMFYUI_DRAFT_FINAL_PROFILES;
type ComfyProfileSettings = Record<"steps" | "width" | "height", number>;
type JsonObject = Record<string, unknown>;
type ComfyRequest = (route: string, init?: RequestInit) => Promise<Response>;

interface ComfyWorkflowOptions {
  workflow: JsonObject;
  profile?: ComfyProfile;
  /** Changes literal steps, width, and height inputs while preserving workflow links. */
  profileOverrides?: Partial<ComfyProfileSettings>;
  outputPath?: string;
  inputImagePath?: string;
  mounts?: ResolvedComputeMount[];
  outputKind?: "image" | "video";
  onSubmitted?: (promptId: string) => void;
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

function asRecord(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer.`);
  }
  return value;
}

function withDeadline(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(positiveInteger(timeoutMs, "timeoutMs"));
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function endpointBaseUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("ComfyUI requires an absolute HTTP or HTTPS service endpoint.");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    /[?#]/.test(url.href)
  ) {
    throw new Error(
      "ComfyUI requires an HTTP or HTTPS endpoint without credentials, a query, or a fragment.",
    );
  }
  return url.href.replace(/\/+$/, "");
}

function redactError(error: unknown, headers?: Record<string, string>): Error {
  const secrets = Object.values(headers ?? {})
    .flatMap((value) => [value, value.replace(/^(?:Bearer|Basic)\s+/i, "")])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const message = error instanceof Error ? error.message : "ComfyUI request failed.";
  return new Error(
    secrets.reduce((current, secret) => current.replaceAll(secret, "[REDACTED]"), message),
  );
}

function endpointRequest(endpoint: ComputeSessionEndpoint, signal: AbortSignal): ComfyRequest {
  const baseUrl = endpointBaseUrl(endpoint.baseUrl);
  return async (route, init) => {
    const headers = new Headers(endpoint.headers);
    new Headers(init?.headers).forEach((value, key) => {
      headers.set(key, value);
    });
    // Keep the credential-bearing request on the endpoint selected by the session.
    const response = await sharedFetch(baseUrl + route, {
      ...init,
      headers,
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`ComfyUI returned HTTP ${response.status}.`);
    }
    return response;
  };
}

async function ensureEndpoint(
  session: ComputeSession,
  signal: AbortSignal,
  mounts?: ResolvedComputeMount[],
) {
  if (!session.ensureService)
    throw new Error("ComfyUI requires a compute session with ensureService.");
  signal.throwIfAborted();
  return session.ensureService({ ...COMFYUI_DEFAULT_BLUEPRINT, mounts: mounts ?? [] }, signal);
}

async function uploadInput(request: ComfyRequest, inputImagePath: string, signal: AbortSignal) {
  const form = new FormData();
  const bytes = await readFile(inputImagePath, { signal });
  form.set("image", new Blob([bytes]), path.basename(inputImagePath));
  const response = await request("/upload/image", { method: "POST", body: form });
  const uploaded = asRecord(await response.json());
  const name = nonemptyString(uploaded?.name);
  if (!name) throw new Error("ComfyUI upload response did not include an image name.");
  const subfolder = nonemptyString(uploaded?.subfolder);
  return subfolder ? `${subfolder}/${name}` : name;
}

function patchWorkflow(workflow: JsonObject, settings: ComfyProfileSettings, image?: string) {
  const patched = structuredClone(workflow);
  let firstImageInput: JsonObject | undefined;
  let usedImagePlaceholder = false;
  for (const value of Object.values(patched)) {
    const node = asRecord(value);
    const inputs = asRecord(node?.inputs);
    if (!inputs) continue;
    for (const [key, setting] of Object.entries(settings)) {
      // ComfyUI API links are arrays. Preserve them when applying profile defaults.
      if (typeof inputs[key] === "number") inputs[key] = setting;
    }
    if (image && inputs.image === "{{inputImage}}") {
      inputs.image = image;
      usedImagePlaceholder = true;
    } else if (node?.class_type === "LoadImage") {
      firstImageInput ??= inputs;
    }
  }
  if (image && !usedImagePlaceholder && firstImageInput) firstImageInput.image = image;
  return patched;
}

function readArtifact(outputs: unknown, kind?: ComfyWorkflowOptions["outputKind"]) {
  for (const output of Object.values(asRecord(outputs) ?? {})) {
    const node = asRecord(output);
    for (const key of ["images", "videos", "gifs"]) {
      const files = node?.[key];
      if (!Array.isArray(files)) continue;
      for (const file of files) {
        const fields = asRecord(file);
        const filename = nonemptyString(fields?.filename);
        if (
          filename &&
          (kind === undefined ||
            (kind === "image" && /.(png|jpe?g|webp)$/i.test(filename)) ||
            (kind === "video" && /.(mp4|webm|mov|mkv|avi)$/i.test(filename)))
        ) {
          return {
            filename,
            subfolder: nonemptyString(fields?.subfolder) ?? "",
            type: nonemptyString(fields?.type) ?? "output",
          };
        }
      }
    }
  }
}

async function waitForArtifact(
  request: ComfyRequest,
  promptId: string,
  interval: number,
  signal: AbortSignal,
  kind?: ComfyWorkflowOptions["outputKind"],
) {
  for (;;) {
    const response = await request(`/history/${encodeURIComponent(promptId)}`);
    const history = asRecord(await response.json());
    const entry = asRecord(history?.[promptId]);
    const artifact = readArtifact(entry?.outputs, kind);
    if (artifact) return artifact;
    const status = asRecord(entry?.status);
    if (status?.status_str === "error") throw new Error("ComfyUI workflow execution failed.");
    if (status?.completed === true)
      throw new Error("ComfyUI workflow completed without an image or video.");
    await delay(interval, undefined, { signal });
  }
}

export async function runComfyWorkflowViaSession(
  session: ComputeSession,
  options: ComfyWorkflowOptions,
) {
  const signal = withDeadline(options.timeoutMs ?? 300_000, options.signal);
  const pollIntervalMs = positiveInteger(options.pollIntervalMs ?? 1_000, "pollIntervalMs");
  const profile = options.profile ?? "draft";
  if (profile !== "draft" && profile !== "final")
    throw new Error("ComfyUI profile must be draft or final.");
  const defaults = COMFYUI_DRAFT_FINAL_PROFILES[profile];
  const settings: ComfyProfileSettings = { ...defaults };
  for (const key of Object.keys(defaults) as Array<keyof ComfyProfileSettings>) {
    const override = options.profileOverrides?.[key];
    if (override !== undefined) settings[key] = positiveInteger(override, key);
  }
  const endpoint = await ensureEndpoint(session, signal, options.mounts);
  try {
    const request = endpointRequest(endpoint, signal);
    const image = options.inputImagePath
      ? await uploadInput(request, options.inputImagePath, signal)
      : undefined;
    const response = await request("/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: patchWorkflow(options.workflow, settings, image),
        client_id: randomUUID(),
      }),
    });
    const promptId = nonemptyString(asRecord(await response.json())?.prompt_id);
    if (!promptId) throw new Error("ComfyUI prompt response did not include a prompt ID.");
    options.onSubmitted?.(promptId);
    const artifact = await waitForArtifact(
      request,
      promptId,
      pollIntervalMs,
      signal,
      options.outputKind,
    );
    const view = await request(`/view?${new URLSearchParams(artifact).toString()}`);
    const bytes = Buffer.from(await view.arrayBuffer());
    if (bytes.length === 0) throw new Error("ComfyUI returned an empty artifact.");
    const sha256 = sha256Buffer(bytes);
    signal.throwIfAborted();
    if (options.outputPath) {
      const destination = path.resolve(options.outputPath);
      atomicWritePlatformFile(path.dirname(destination), destination, bytes);
    }
    return {
      ok: true as const,
      outputPaths: options.outputPath ? [options.outputPath] : [],
      data: {
        promptId,
        profile,
        sha256,
        bytes: bytes.length,
        backendId: session.backendId,
        filename: artifact.filename,
      },
    };
  } catch (error) {
    throw redactError(signal.aborted ? signal.reason : error, endpoint.headers);
  }
}

async function checkHealth(endpoint: ComputeSessionEndpoint, signal: AbortSignal) {
  try {
    const response = await endpointRequest(endpoint, signal)(COMFYUI_DEFAULT_BLUEPRINT.healthPath);
    await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    throw redactError(signal.aborted ? signal.reason : error, endpoint.headers);
  }
}

interface ComfyProviderOptions {
  pool: "imageProviders" | "videoProviders";
  provider: {
    id: string;
    enabled: boolean;
    baseUrlEnv?: string;
    apiKeyEnv?: string;
    endpointUrl?: string;
  };
  repoRoot?: string;
  unified?: UnifiedResourceRegistryFile;
  computeSession?: ComputeSession;
  env?: NodeJS.ProcessEnv;
}

function assertComfyProviderEnabled({ provider, pool }: ComfyProviderOptions) {
  if (!provider.enabled || isToolDisabled(provider.id)) {
    throw new ResourceDisabledError(pool, provider.id);
  }
}

function resolveComfyCompute(options: ComfyProviderOptions) {
  assertComfyProviderEnabled(options);
  const { provider, pool } = options;
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? process.cwd();
  const unified =
    options.unified ?? loadUnifiedResourceRegistry(repoRoot, { hydrateContext: false }).unified;
  const entry = unified.resources.find((resource) => resource.id === COMFYUI_HTTP_PROVIDER_ID);
  if (!entry) throw new Error("The ComfyUI HTTP resource is missing from the resource registry.");
  const category = pool === "imageProviders" ? "image_provider" : "video_provider";
  const capability = pool === "imageProviders" ? "capability:t2i" : "capability:i2v";
  if (
    !entry.enabled ||
    entry.disabledTags?.includes(RESOURCE_CATEGORY_TAGS[category]) ||
    entry.disabledTags?.includes(capability)
  ) {
    throw new ResourceDisabledError(pool, provider.id);
  }
  const { backendId, def } = resolveResourceComputeTarget({ unified, entry });
  const registry = defaultComputeBackendRegistry;
  if (!registry.evaluateEnabledState(backendId, def).enabled) {
    throw new ResourceDisabledError("compute", backendId);
  }
  const requiredModes: ComputeMode[] = ["http_service", ...(entry.compute?.requiredModes ?? [])];
  const mounts = resolveResourceComputeMounts({ entry, def });
  return { unified, entry, backendId, def, repoRoot, env, requiredModes, mounts };
}

function resolveComfyService(
  options: ComfyProviderOptions,
  compute: ReturnType<typeof resolveComfyCompute>,
) {
  const { def, entry, env, requiredModes } = compute;
  // Standalone callers may import a provider without loading the resource package entry point.
  const adapter =
    defaultComputeBackendRegistry.get(def.adapterId) ??
    BUILTIN_COMPUTE_BACKENDS.find((item) => item.adapterId === def.adapterId);
  if (
    !adapter ||
    requiredModes.some(
      (mode) => !def.supportedModes.includes(mode) || !adapter.supportedModes.includes(mode),
    )
  ) {
    throw new Error(
      "The selected ComfyUI compute backend does not support the required service modes.",
    );
  }
  const binding = entry.binding.kind === "http_api" ? entry.binding : undefined;
  const baseUrlEnv = options.provider.baseUrlEnv ?? binding?.baseUrlEnv ?? "COMFYUI_HTTP_BASE_URL";
  const configuredUrl =
    env[baseUrlEnv]?.trim() || options.provider.endpointUrl?.trim() || binding?.endpointUrl;
  if (def.adapterId !== "local_host") return { adapter };
  const baseUrl = endpointBaseUrl(
    configuredUrl ||
      nonemptyString(def.config.httpBaseUrl) ||
      "http://127.0.0.1:" + COMFYUI_DEFAULT_BLUEPRINT.port,
  );
  const apiKeyEnv = options.provider.apiKeyEnv ?? binding?.apiKeyEnv;
  const apiKey = apiKeyEnv ? env[apiKeyEnv]?.trim() : undefined;
  const localEndpoint: ComputeSessionEndpoint = {
    baseUrl,
    ...(apiKey ? { headers: { Authorization: "Bearer " + apiKey } } : {}),
  };
  return { adapter, localEndpoint };
}

export function probeComfyHttpProvider(options: ComfyProviderOptions): {
  available: boolean;
  status: "ready" | "disabled" | "blocked";
  detail: string;
} {
  try {
    const compute = resolveComfyCompute(options);
    const { localEndpoint } = resolveComfyService(options, compute);
    return {
      available: true,
      status: "ready",
      detail: localEndpoint
        ? "ComfyUI HTTP endpoint resolved for local compute."
        : "ComfyUI HTTP service uses compute backend '" + compute.backendId + "'.",
    };
  } catch (error) {
    const disabled = error instanceof ResourceDisabledError;
    return {
      available: false,
      status: disabled ? "disabled" : "blocked",
      detail: disabled
        ? "The ComfyUI HTTP provider or its compute backend is disabled."
        : "ComfyUI HTTP requires valid endpoint and compute configuration, including any required mounts.",
    };
  }
}

export async function runComfyProviderWorkflow(
  options: ComfyProviderOptions,
  workflowOptions: ComfyWorkflowOptions,
) {
  assertComfyProviderEnabled(options);
  workflowOptions.signal?.throwIfAborted();
  const injectedSession = options.computeSession;
  if (injectedSession && !options.unified) {
    return runComfyWorkflowViaSession(injectedSession, workflowOptions);
  }
  const compute = resolveComfyCompute(options);
  const { unified, entry, repoRoot, env, requiredModes, mounts, backendId } = compute;
  if (injectedSession) {
    return runComfyWorkflowViaSession(injectedSession, { ...workflowOptions, mounts });
  }
  const { adapter, localEndpoint } = resolveComfyService(options, compute);
  if (!defaultComputeBackendRegistry.has(adapter.adapterId)) {
    defaultComputeBackendRegistry.register(adapter);
  }
  const { result } = await withComputeSession(
    {
      unified,
      entry,
      repoRoot,
      env,
      requiredModes,
      leaseKey: "comfyui-http:" + backendId,
      timeoutMs: workflowOptions.timeoutMs,
    },
    (session) => {
      // A pooled local session may be reused by requests with different endpoint settings.
      const ensureService = session.ensureService?.bind(session);
      const endpointSession: ComputeSession =
        localEndpoint && ensureService
          ? {
              ...session,
              async ensureService(blueprint, signal) {
                const endpoint = await ensureService(blueprint, signal);
                return {
                  baseUrl: localEndpoint.baseUrl,
                  headers: { ...endpoint.headers, ...localEndpoint.headers },
                };
              },
            }
          : session;
      return runComfyWorkflowViaSession(endpointSession, { ...workflowOptions, mounts });
    },
  );
  return result;
}

export function resolveComfyWorkflow(workflow: unknown, fallback: () => JsonObject): JsonObject {
  if (workflow === undefined) return fallback();
  const apiWorkflow = asRecord(workflow);
  if (!apiWorkflow) throw new Error("ComfyUI requires a workflow object in API format.");
  return apiWorkflow;
}

export const COMFYUI_HTTP_RESOURCE_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  {
    adapterId: COMFYUI_HTTP_ADAPTER_ID,
    name: "ComfyUI HTTP Image and Video Adapter",
    bindingKind: "http_api",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.image_provider,
      RESOURCE_CATEGORY_TAGS.video_provider,
      "capability:t2i",
      "capability:i2v",
      "transport:http_api",
    ],
    allowedInstanceTagPrefixes: ["domain:", "capability:", "governance:"],
    async probe(entry, ctx) {
      const toolId = entry.id;
      if (!entry.enabled)
        return {
          toolId,
          available: false,
          status: "disabled",
          detail: "ComfyUI HTTP is disabled.",
        };
      const backendId = entry.compute?.default ?? "local";
      const binding = entry.binding;
      const env = ctx.env ?? process.env;
      const baseUrl =
        binding.kind === "http_api" &&
        ((binding.baseUrlEnv ? env[binding.baseUrlEnv]?.trim() : undefined) || binding.endpointUrl);
      if (!baseUrl) {
        return {
          toolId,
          available: false,
          status: "blocked",
          compat: { backendId },
          detail:
            "ComfyUI health requires a configured endpoint or a compute session for backend '" +
            backendId +
            "'.",
        };
      }
      const apiKey =
        binding.kind === "http_api" && binding.apiKeyEnv
          ? env[binding.apiKeyEnv]?.trim()
          : undefined;
      try {
        await checkHealth(
          { baseUrl, headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined },
          withDeadline(ctx.timeoutMs ?? 5_000),
        );
        return {
          toolId,
          available: true,
          status: "ready",
          compat: { backendId },
          detail: "ComfyUI HTTP endpoint is ready.",
        };
      } catch (error) {
        return {
          toolId,
          available: false,
          status: "degraded",
          compat: { backendId },
          detail: error instanceof Error ? error.message : "ComfyUI health check failed.",
        };
      }
    },
    async invoke(entry, req, session): Promise<ToolInvokeResult> {
      if (!session?.ensureService)
        return {
          ok: false,
          error: "ComfyUI HTTP requires an injected compute session with ensureService.",
        };
      if (!entry.enabled) return { ok: false, error: "ComfyUI HTTP is disabled." };
      try {
        if (req.action === "health") {
          const signal = withDeadline(req.timeoutMs ?? 5_000, req.signal);
          await checkHealth(await ensureEndpoint(session, signal), signal);
          return { ok: true, data: { backendId: session.backendId } };
        }
        if (req.action !== "draft" && req.action !== "final" && req.action !== "generate") {
          return { ok: false, error: "Unsupported ComfyUI HTTP action." };
        }
        const args = req.args ?? {};
        const workflow = asRecord(args.workflow);
        if (!workflow)
          return { ok: false, error: "ComfyUI generation requires a workflow object." };
        const profile = req.action === "generate" ? args.profile : req.action;
        if (profile !== undefined && profile !== "draft" && profile !== "final") {
          return { ok: false, error: "ComfyUI profile must be draft or final." };
        }
        const outputPath = nonemptyString(args.outputPath);
        const inputImagePath = nonemptyString(args.inputImagePath);
        return await runComfyWorkflowViaSession(session, {
          workflow,
          profile,
          profileOverrides: asRecord(args.profileOverrides),
          outputPath: outputPath && path.resolve(req.cwd ?? process.cwd(), outputPath),
          inputImagePath: inputImagePath && path.resolve(req.cwd ?? process.cwd(), inputImagePath),
          timeoutMs: req.timeoutMs,
          pollIntervalMs:
            args.pollIntervalMs === undefined
              ? undefined
              : positiveInteger(args.pollIntervalMs, "pollIntervalMs"),
          signal: req.signal,
        });
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : "ComfyUI request failed.",
        };
      }
    },
  },
];
