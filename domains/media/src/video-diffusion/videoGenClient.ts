import fs from "node:fs";
import path from "node:path";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type { VideoGenMode } from "../../../../platform/contracts/index.js";
import type { VideoProviderPlugin } from "../shared/contracts/index.js";

export type CloudVideoJobRequest = {
  prompt: string;
  negativePrompt?: string;
  mode: VideoGenMode;
  durationSec?: number;
  aspectRatio?: string;
  seed?: number;
  referenceUrls?: Array<{ role: string; url: string }>;
  model?: string;
  generateAudio?: boolean;
  extra?: Record<string, unknown>;
};

export type CloudVideoJobSubmission = {
  providerId: string;
  jobId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  videoUrl?: string;
  raw?: Record<string, unknown>;
};

export interface CloudVideoOptions {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

const GENERATIONS_PATH = "/v1/videos/generations";

export function resolveVideoProviderEnv(
  provider: VideoProviderPlugin,
  env: NodeJS.ProcessEnv = process.env,
): { baseUrl: string; apiKey: string; model?: string } {
  if (!provider.enabled || isToolDisabled(provider.id)) {
    throw new ResourceDisabledError("videoProviders", provider.id);
  }
  const baseUrlEnv = provider.baseUrlEnv?.trim();
  const apiKeyEnv = provider.apiKeyEnv?.trim();
  const baseUrl = baseUrlEnv && env[baseUrlEnv]?.trim();
  const apiKey = apiKeyEnv && env[apiKeyEnv]?.trim();
  if (!baseUrl || !apiKey) {
    const missing = [];
    if (!baseUrl) missing.push(baseUrlEnv || "baseUrlEnv");
    if (!apiKey) missing.push(apiKeyEnv || "apiKeyEnv");
    throw new Error(
      `Video provider '${provider.id}' requires environment variables: ${missing.join(", ")}.`,
    );
  }
  const url = URL.parse(baseUrl);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error(`Video provider '${provider.id}' requires an HTTP(S) URL in ${baseUrlEnv}.`);
  }
  const model =
    (provider.modelEnv && env[provider.modelEnv]?.trim()) || provider.defaultModel?.trim();
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, model };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function jobStatus(value: unknown): CloudVideoJobSubmission["status"] {
  const status = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (["queued", "pending", "submitted"].includes(status)) return "queued";
  if (["running", "processing", "in_progress"].includes(status)) return "running";
  if (["succeeded", "success", "completed"].includes(status)) return "succeeded";
  if (["failed", "error", "cancelled", "canceled", "expired"].includes(status)) return "failed";
  throw new Error("Video provider returned a missing or unknown job status.");
}

function parseJob(
  providerId: string,
  raw: Record<string, unknown>,
  polledJobId?: string,
): CloudVideoJobSubmission {
  const data = { ...raw, ...asRecord(raw.data) };
  const id = data.jobId ?? data.job_id ?? data.taskId ?? data.task_id ?? data.id ?? polledJobId;
  const jobId = typeof id === "number" ? String(id) : id;
  if (typeof jobId !== "string" || !jobId.trim()) {
    throw new Error(`Video provider '${providerId}' returned no job ID.`);
  }
  // A submission may acknowledge only an ID. Polls must report the job's state.
  const state = data.status ?? data.state ?? data.task_status;
  const status = jobStatus(state ?? (data.error ? "failed" : polledJobId ? undefined : "queued"));
  const output = asRecord(data.output) ?? asRecord(data.result);
  const url =
    data.videoUrl ??
    data.video_url ??
    output?.videoUrl ??
    output?.video_url ??
    output?.url ??
    data.url;
  return {
    providerId,
    jobId,
    status,
    videoUrl: typeof url === "string" && url.trim() ? url : undefined,
    raw,
  };
}

async function requestVideoJob(
  provider: VideoProviderPlugin,
  path: string,
  options: CloudVideoOptions,
  request?: CloudVideoJobRequest,
): Promise<Record<string, unknown>> {
  if (provider.kind !== "http_video_api") {
    throw new Error(`Video provider '${provider.id}' must have kind 'http_video_api'.`);
  }
  const { baseUrl, apiKey, model } = resolveVideoProviderEnv(provider, options.env);
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(`Video provider '${provider.id}' timed out.`, "TimeoutError"),
    );
  }, provider.timeoutSec * 1000);
  try {
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${baseUrl}/${path.replace(/^\/+/, "")}`, {
      method: request ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(request && { "Content-Type": "application/json" }),
      },
      body: request && JSON.stringify({ ...request, model: request.model ?? model }),
      signal,
      redirect: "manual",
    });
    const text = await response.text();
    let raw: Record<string, unknown> | undefined;
    try {
      raw = asRecord(JSON.parse(text));
    } catch {
      // HTTP errors can also carry plain text. Successful responses require a JSON object.
    }
    if (!response.ok) {
      const error = raw?.error;
      const detail = asRecord(error)?.message ?? raw?.message ?? error ?? text;
      const message = typeof detail === "string" && detail.trim() ? detail : response.statusText;
      const safe = message
        .replaceAll(apiKey, "[REDACTED]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      throw new Error(
        `Video provider '${provider.id}' failed (HTTP ${response.status}) ${safe}`.trim(),
      );
    }
    if (!raw) throw new Error(`Video provider '${provider.id}' returned invalid JSON.`);
    return raw;
  } finally {
    clearTimeout(timer);
  }
}

export async function submitHttpCloudVideoJob(
  provider: VideoProviderPlugin,
  request: CloudVideoJobRequest,
  options: CloudVideoOptions = {},
): Promise<CloudVideoJobSubmission> {
  if (!provider.modes.includes(request.mode)) {
    throw new Error(`Video provider '${provider.id}' does not support mode '${request.mode}'.`);
  }
  const { durationSec } = request;
  if (durationSec !== undefined && provider.durationRangeSec) {
    const [min, max] = provider.durationRangeSec;
    if (!Number.isFinite(durationSec) || durationSec < min || durationSec > max) {
      throw new Error(
        `Video provider '${provider.id}' requires durationSec between ${min} and ${max}.`,
      );
    }
  }
  const path = provider.endpointPath ?? GENERATIONS_PATH;
  const raw = await requestVideoJob(provider, path, options, request);
  return parseJob(provider.id, raw);
}

export async function pollHttpCloudVideoJob(
  provider: VideoProviderPlugin,
  jobId: string,
  options: CloudVideoOptions = {},
): Promise<CloudVideoJobSubmission> {
  if (!jobId.trim()) throw new Error("Polling a video job requires a job ID.");
  const template = provider.statusPathTemplate ?? `${GENERATIONS_PATH}/{{jobId}}`;
  const path = template.replaceAll("{{jobId}}", encodeURIComponent(jobId));
  const raw = await requestVideoJob(provider, path, options);
  return parseJob(provider.id, raw, jobId);
}

export async function downloadHttpVideoFile(
  provider: VideoProviderPlugin,
  videoUrl: string,
  outputPath: string,
  options: CloudVideoOptions = {},
): Promise<{ outputPath: string; bytes: number }> {
  const parsedUrl = URL.parse(videoUrl.trim());
  if (!parsedUrl || (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:")) {
    throw new Error(`Video provider '${provider.id}' returned an invalid video URL.`);
  }
  const env = options.env ?? process.env;
  const baseUrlEnv = provider.baseUrlEnv?.trim();
  const apiKeyEnv = provider.apiKeyEnv?.trim();
  const baseUrl = baseUrlEnv ? env[baseUrlEnv]?.trim() : undefined;
  const apiKey = apiKeyEnv ? env[apiKeyEnv]?.trim() : undefined;
  const parsedBase = baseUrl ? URL.parse(baseUrl) : null;
  const sameOrigin = Boolean(parsedBase && parsedBase.origin === parsedUrl.origin);

  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(`Video download for '${provider.id}' timed out.`, "TimeoutError"),
    );
  }, provider.timeoutSec * 1000);

  let tempPath: string | undefined;
  try {
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(parsedUrl.toString(), {
      method: "GET",
      headers: sameOrigin && apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal,
      redirect: "follow",
    });
    if (!response.ok) {
      const safeStatus = (response.statusText || "").replaceAll(apiKey ?? "", "[REDACTED]").trim();
      throw new Error(
        `Video download for '${provider.id}' failed (HTTP ${response.status})${safeStatus ? ` ${safeStatus}` : ""}.`,
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new Error(`Video download for '${provider.id}' returned an empty file.`);
    }
    const resolvedOutput = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
    tempPath = `${resolvedOutput}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tempPath, bytes);
    fs.renameSync(tempPath, resolvedOutput);
    tempPath = undefined;
    return { outputPath, bytes: bytes.byteLength };
  } finally {
    clearTimeout(timer);
    if (tempPath) {
      fs.rmSync(tempPath, { force: true });
    }
  }
}
