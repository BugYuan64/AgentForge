import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type { VideoProviderPlugin } from "../shared/contracts/index.js";
import {
  classifyVideoProviderFailure,
  VideoGenExecutionError,
  type VideoGenJobInput,
  type VideoGenJobResult,
  type VideoGenProbeResult,
  type VideoGenProviderModule,
} from "./videoGenRegistry.js";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const TERMINAL_FAILED_STATUSES = new Set([
  "failed",
  "fail",
  "error",
  "cancelled",
  "canceled",
  "expired",
  "rejected",
]);
const TERMINAL_SUCCEEDED_STATUSES = new Set(["succeeded", "completed", "done", "success"]);
const ACTIVE_STATUSES = new Set([
  "queued",
  "pending",
  "submitted",
  "running",
  "in_progress",
  "processing",
]);

export function hasMp4OrVideoHeader(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size < 16) return false;
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 12) return false;
    if (header.subarray(4, 8).toString("ascii") === "ftyp") return true;
    // WebM/Matroska EBML header
    if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function normalizeHttpApiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("HTTP video provider baseUrl is empty.");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`HTTP video provider baseUrl must use http(s)://, got '${parsed.protocol}'.`);
  }
  return trimmed;
}

export function resolveHttpApiEndpointUrl(baseUrl: string, rawPath: string): string {
  if (/^https?:\/\//i.test(rawPath)) {
    return rawPath;
  }
  const base = normalizeHttpApiBaseUrl(baseUrl);
  const rel = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  // Avoid duplicating /v1/v1 when baseUrl already ends in /v1 and endpointPath starts with /v1/.
  if (/\/v1$/i.test(base) && /^\/v1(\/|$)/i.test(rel)) {
    return `${base}${rel.slice(3)}`;
  }
  return `${base}${rel}`;
}

function resolveEnvCredentials(
  provider: VideoProviderPlugin,
  env: NodeJS.ProcessEnv,
  explicitModel?: string,
) {
  const baseUrlKey = provider.baseUrlEnv?.trim();
  const apiKeyKey = provider.apiKeyEnv?.trim();
  const modelKey = provider.modelEnv?.trim();
  const baseUrl = baseUrlKey ? env[baseUrlKey]?.trim() : undefined;
  const apiKey = apiKeyKey ? env[apiKeyKey]?.trim() : undefined;
  const model =
    explicitModel?.trim() ||
    (modelKey ? env[modelKey]?.trim() : undefined) ||
    provider.defaultModel?.trim();
  return { baseUrlKey, apiKeyKey, modelKey, baseUrl, apiKey, model };
}

function buildAuthHeaders(provider: VideoProviderPlugin, apiKey: string): Record<string, string> {
  const headerName = provider.authHeaderName?.trim() || "Authorization";
  if (headerName.toLowerCase() === "authorization") {
    return { [headerName]: `Bearer ${apiKey}` };
  }
  return { [headerName]: apiKey };
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(Math.max(1_000, timeoutMs));
  if (!external) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([external, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(external.reason ?? timeoutSignal.reason);
  if (external.aborted || timeoutSignal.aborted) {
    onAbort();
  } else {
    external.addEventListener("abort", onAbort, { once: true });
    timeoutSignal.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

export function extractHttpVideoEnvelope(payload: unknown): {
  jobId?: string;
  status?: string;
  videoUrl?: string;
  b64Video?: string;
  errorMessage?: string;
  seed?: number;
} {
  const root = asRecord(payload);
  if (!root) return {};
  const dataObj = asRecord(root.data);
  const dataArr = Array.isArray(root.data) ? root.data : undefined;
  const firstDataItem = dataArr ? asRecord(dataArr[0]) : undefined;
  const outputObj = asRecord(root.output);
  const errorObj = asRecord(root.error);

  const jobId =
    pickString(root, ["id", "job_id", "jobId", "task_id", "taskId", "request_id"]) ??
    pickString(dataObj, ["id", "job_id", "jobId", "task_id", "taskId"]);

  const rawStatus =
    pickString(root, ["status", "state"]) ??
    pickString(dataObj, ["status", "state"]) ??
    pickString(outputObj, ["status", "state"]);

  const videoUrl =
    pickString(root, ["video_url", "videoUrl", "output_url", "outputUrl", "url"]) ??
    pickString(dataObj, ["video_url", "videoUrl", "output_url", "outputUrl", "url"]) ??
    pickString(firstDataItem, ["video_url", "videoUrl", "output_url", "url"]) ??
    pickString(outputObj, ["video_url", "videoUrl", "url"]);

  const b64Video =
    pickString(root, ["b64_json", "video_base64", "videoBase64"]) ??
    pickString(firstDataItem, ["b64_json", "video_base64"]);

  const errorMessage =
    pickString(errorObj, ["message", "detail", "code"]) ??
    (typeof root.error === "string" ? root.error.trim() : undefined) ??
    pickString(root, ["message", "detail", "failure_reason"]);

  const seedRaw = root.seed ?? dataObj?.seed;
  const seed = typeof seedRaw === "number" && Number.isFinite(seedRaw) ? seedRaw : undefined;

  return {
    jobId,
    status: rawStatus?.toLowerCase(),
    videoUrl: videoUrl && /^https?:\/\//i.test(videoUrl) ? videoUrl : undefined,
    b64Video,
    errorMessage,
    seed,
  };
}

function encodeLocalImageAsDataUrl(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext] ?? "image/png";
  const bytes = fs.readFileSync(filePath);
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function buildHttpVideoRequestPayload(
  provider: VideoProviderPlugin,
  input: VideoGenJobInput,
  model: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    prompt: input.prompt,
  };
  if (input.negativePrompt?.trim() && provider.negativeCharLimit !== 0) {
    body.negative_prompt = input.negativePrompt.trim();
  }
  if (input.durationSec !== undefined && Number.isFinite(input.durationSec)) {
    const minDuration = provider.minDurationSec ?? provider.durationRangeSec?.[0];
    if (minDuration !== undefined && input.durationSec < minDuration) {
      throw new VideoGenExecutionError(
        `HTTP video provider '${provider.id}' requires durationSec >= ${minDuration}s (got ${input.durationSec}s).`,
        { providerId: provider.id, errorCode: "PROVIDER_ERROR", retryable: false },
      );
    }
    if (
      provider.supportedDurations?.length &&
      !provider.supportedDurations.some((allowed) => Math.abs(allowed - input.durationSec!) <= 0.01)
    ) {
      throw new VideoGenExecutionError(
        `HTTP video provider '${provider.id}' supports only durations [${provider.supportedDurations.join(", ")}]s (got ${input.durationSec}s).`,
        { providerId: provider.id, errorCode: "PROVIDER_ERROR", retryable: false },
      );
    }
    body.seconds = Math.max(1, Math.round(input.durationSec));
  }
  if (input.aspectRatio?.trim()) {
    body.aspect_ratio = input.aspectRatio.trim();
  }
  const effectiveResolution =
    input.resolution ??
    (input.draftOnly
      ? (provider.defaultDraftResolution ?? "480p")
      : (provider.defaultFinalResolution ?? undefined));
  if (effectiveResolution) {
    body.resolution = effectiveResolution;
  }
  if (input.seed !== undefined && Number.isFinite(input.seed) && provider.supportsSeed !== false) {
    body.seed = input.seed;
  }
  if (input.generateAudio !== undefined || input.enableAudio !== undefined) {
    body.enable_audio = input.enableAudio ?? input.generateAudio;
  }

  const pickRef = (roles: readonly string[]) => {
    const urlHit = input.referenceUrls?.find((r) => roles.includes(r.role.toLowerCase()));
    if (urlHit?.url) return urlHit.url;
    const pathHit = input.referencePaths?.find((r) => roles.includes(r.role.toLowerCase()));
    if (pathHit?.path && fs.statSync(pathHit.path, { throwIfNoEntry: false })?.isFile()) {
      return encodeLocalImageAsDataUrl(pathHit.path);
    }
    return undefined;
  };

  const firstFrame = pickRef(["first_frame", "subject_image"]);
  const lastFrame = pickRef(["last_frame"]);
  if (firstFrame) {
    body.input_reference = firstFrame;
    body.first_frame_image = firstFrame;
  }
  if (lastFrame) {
    body.last_frame_image = lastFrame;
  }
  const videoUrlRef = input.referenceUrls?.find((r) =>
    ["pacing_video", "motion_video", "video"].includes(r.role.toLowerCase()),
  );
  if (videoUrlRef?.url) {
    body.reference_video_url = videoUrlRef.url;
  }
  return body;
}

async function readSafeErrorText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 1000);
  } catch {
    return "";
  }
}

async function saveBinaryAndVerifyVideo(
  buffer: Buffer,
  outputPath: string,
  providerId: string,
  jobId?: string,
): Promise<void> {
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, buffer);
  try {
    if (!hasMp4OrVideoHeader(tempPath)) {
      throw new VideoGenExecutionError(
        `HTTP video provider '${providerId}' returned an invalid video payload (missing MP4/WebM header).`,
        { providerId, jobId, errorCode: "PROVIDER_ERROR", retryable: false },
      );
    }
    fs.renameSync(tempPath, resolved);
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

async function downloadVideoToOutput(input: {
  provider: VideoProviderPlugin;
  apiKey: string;
  targetUrl: string;
  sendAuth: boolean;
  outputPath: string;
  jobId?: string;
  signal: AbortSignal;
}): Promise<void> {
  const headers: Record<string, string> = input.sendAuth
    ? buildAuthHeaders(input.provider, input.apiKey)
    : {};
  const res = await fetch(input.targetUrl, {
    method: "GET",
    headers,
    signal: input.signal,
  });
  if (!res.ok) {
    const bodyText = await readSafeErrorText(res);
    const classified = classifyVideoProviderFailure({
      errorMessage: `HTTP ${res.status} downloading video: ${bodyText}`,
      operationKind: "read",
    });
    throw new VideoGenExecutionError(
      `[${classified.code}] Failed to download video from '${input.provider.id}' (HTTP ${res.status}).`,
      {
        providerId: input.provider.id,
        jobId: input.jobId,
        errorCode: classified.code,
        retryable: classified.retryableOnPoll,
        retryableOnPoll: classified.retryableOnPoll,
        retryAfterSec: classified.retryAfterSec,
      },
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  await saveBinaryAndVerifyVideo(bytes, input.outputPath, input.provider.id, input.jobId);
}

function buildJobUrl(baseUrl: string, template: string, jobId: string): string {
  const pathPart = template.replace(/\{(?:jobId|id|taskId)\}/g, encodeURIComponent(jobId));
  return resolveHttpApiEndpointUrl(baseUrl, pathPart);
}

function assertProviderReady(
  provider: VideoProviderPlugin,
  env: NodeJS.ProcessEnv = process.env,
  explicitModel?: string,
): { baseUrl: string; apiKey: string; model: string } {
  if (!provider.enabled || isToolDisabled(provider.id)) {
    throw new ResourceDisabledError("videoProviders", provider.id);
  }
  const creds = resolveEnvCredentials(provider, env, explicitModel);
  if (!creds.baseUrl || !creds.apiKey || !creds.model) {
    const missing: string[] = [];
    if (!creds.baseUrl) missing.push(creds.baseUrlKey ?? "baseUrlEnv");
    if (!creds.apiKey) missing.push(creds.apiKeyKey ?? "apiKeyEnv");
    if (!creds.model) missing.push(creds.modelKey ?? "defaultModel");
    throw new VideoGenExecutionError(
      `HTTP video provider '${provider.id}' missing required configuration: ${missing.join(", ")}.`,
      { providerId: provider.id, errorCode: "AUTH_ERROR", retryable: false },
    );
  }
  const normalizedBase = normalizeHttpApiBaseUrl(creds.baseUrl);
  return { baseUrl: normalizedBase, apiKey: creds.apiKey, model: creds.model };
}

export function createHttpApiVideoProviderModule(
  options: { id?: string; pollIntervalMs?: number } = {},
): VideoGenProviderModule {
  const pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 3_000);

  return {
    id: options.id ?? "http-api-video-default",
    kind: "http_api",
    probe(
      provider: VideoProviderPlugin,
      env: NodeJS.ProcessEnv = process.env,
    ): VideoGenProbeResult {
      if (!provider.enabled || isToolDisabled(provider.id)) {
        return {
          available: false,
          status: "disabled",
          detail: `HTTP video provider '${provider.id}' is disabled (enabled: false).`,
        };
      }
      const creds = resolveEnvCredentials(provider, env);
      const missing: string[] = [];
      if (!creds.baseUrl) missing.push(creds.baseUrlKey ?? "baseUrlEnv");
      if (!creds.apiKey) missing.push(creds.apiKeyKey ?? "apiKeyEnv");
      if (!creds.model) missing.push(creds.modelKey ?? "defaultModel");
      if (missing.length > 0) {
        return {
          available: false,
          status: "optional_unconfigured",
          detail: `Missing env/config for '${provider.id}': ${missing.join(", ")}.`,
        };
      }
      try {
        normalizeHttpApiBaseUrl(creds.baseUrl!);
      } catch (err) {
        return {
          available: false,
          status: "unavailable",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
      const constraintBits = [
        provider.minDurationSec !== undefined
          ? `minDurationSec=${provider.minDurationSec}`
          : undefined,
        provider.supportedDurations?.length
          ? `supportedDurations=[${provider.supportedDurations.join(",")}]`
          : undefined,
        provider.supportsDraftToFinal !== undefined
          ? `supportsDraftToFinal=${provider.supportsDraftToFinal}`
          : undefined,
        provider.supportsSeed !== undefined ? `supportsSeed=${provider.supportsSeed}` : undefined,
      ].filter(Boolean);
      return {
        available: true,
        status: "ready",
        detail: `HTTP video provider '${provider.id}' configured (${provider.baseUrlEnv ?? "env"}, endpoint=${provider.endpointPath ?? "/videos"}, model=${creds.model}${constraintBits.length ? `, ${constraintBits.join(", ")}` : ""}).`,
      };
    },

    async pollStatus(provider, jobId, env, outputPath, opts) {
      const { baseUrl, apiKey } = assertProviderReady(provider, env);
      const statusTemplate = provider.statusPathTemplate?.trim() || "/videos/{jobId}";
      const contentTemplate = provider.contentPathTemplate?.trim() || "/videos/{jobId}/content";
      const statusUrl = buildJobUrl(baseUrl, statusTemplate, jobId);
      const signal = combineSignals(provider.timeoutSec * 1000, opts?.signal);
      const res = await fetch(statusUrl, {
        method: "GET",
        headers: buildAuthHeaders(provider, apiKey),
        signal,
      });
      if (!res.ok) {
        const bodyText = await readSafeErrorText(res);
        const retryAfter = res.headers.get("retry-after");
        const classified = classifyVideoProviderFailure({
          errorMessage: `HTTP ${res.status}${retryAfter ? ` retry-after=${retryAfter}` : ""}: ${bodyText}`,
          operationKind: "poll",
        });
        throw new VideoGenExecutionError(
          `[${classified.code}] HTTP video poll '${provider.id}' failed (HTTP ${res.status}).`,
          {
            providerId: provider.id,
            jobId,
            errorCode: classified.code,
            retryable: classified.retryableOnPoll,
            retryableOnPoll: classified.retryableOnPoll,
            retryAfterSec: classified.retryAfterSec,
          },
        );
      }

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.startsWith("video/") && outputPath) {
        await saveBinaryAndVerifyVideo(
          Buffer.from(await res.arrayBuffer()),
          outputPath,
          provider.id,
          jobId,
        );
        return {
          providerId: provider.id,
          jobId,
          status: "succeeded",
          outputPath,
        };
      }

      const payload = await res.json();
      const envMeta = extractHttpVideoEnvelope(payload);
      const rawStatus = envMeta.status ?? "";
      if (TERMINAL_FAILED_STATUSES.has(rawStatus)) {
        return {
          providerId: provider.id,
          jobId: envMeta.jobId ?? jobId,
          status: "failed",
          logs: envMeta.errorMessage ?? `Remote job ended with status '${rawStatus}'.`,
        };
      }

      const done =
        TERMINAL_SUCCEEDED_STATUSES.has(rawStatus) || Boolean(envMeta.videoUrl || envMeta.b64Video);
      if (done && outputPath) {
        if (envMeta.b64Video) {
          await saveBinaryAndVerifyVideo(
            Buffer.from(envMeta.b64Video, "base64"),
            outputPath,
            provider.id,
            envMeta.jobId ?? jobId,
          );
        } else if (envMeta.videoUrl) {
          await downloadVideoToOutput({
            provider,
            apiKey,
            targetUrl: envMeta.videoUrl,
            sendAuth: false,
            outputPath,
            jobId: envMeta.jobId ?? jobId,
            signal,
          });
        } else {
          const contentUrl = buildJobUrl(baseUrl, contentTemplate, envMeta.jobId ?? jobId);
          await downloadVideoToOutput({
            provider,
            apiKey,
            targetUrl: contentUrl,
            sendAuth: true,
            outputPath,
            jobId: envMeta.jobId ?? jobId,
            signal,
          });
        }
        return {
          providerId: provider.id,
          jobId: envMeta.jobId ?? jobId,
          status: "succeeded",
          outputPath,
          ...(envMeta.videoUrl ? { videoUrl: envMeta.videoUrl } : {}),
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
        };
      }

      const status: VideoGenJobResult["status"] = ACTIVE_STATUSES.has(rawStatus)
        ? rawStatus === "queued" || rawStatus === "pending" || rawStatus === "submitted"
          ? "queued"
          : "running"
        : done
          ? "succeeded"
          : "running";
      return {
        providerId: provider.id,
        jobId: envMeta.jobId ?? jobId,
        status,
        ...(envMeta.videoUrl ? { videoUrl: envMeta.videoUrl } : {}),
        ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
      };
    },

    async generate(provider, input, env) {
      const { baseUrl, apiKey, model } = assertProviderReady(provider, env, input.model);
      const endpointPath = provider.endpointPath?.trim() || "/videos";
      const submitUrl = resolveHttpApiEndpointUrl(baseUrl, endpointPath);
      const body = buildHttpVideoRequestPayload(provider, input, model);
      const timeoutMs = (input.pollTimeoutSec ?? provider.timeoutSec) * 1000;
      const submitSignal = combineSignals(Math.min(timeoutMs, 120_000), input.signal);

      let response: Response;
      try {
        response = await fetch(submitUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...buildAuthHeaders(provider, apiKey),
          },
          body: JSON.stringify(body),
          signal: submitSignal,
        });
      } catch (err) {
        const timedOut =
          (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) ||
          submitSignal.aborted;
        const classified = classifyVideoProviderFailure({
          errorMessage: err instanceof Error ? err.message : String(err),
          timedOut,
          operationKind: "submit",
        });
        throw new VideoGenExecutionError(
          `[${classified.code}] HTTP video submit '${provider.id}' failed: ${classified.summary}`,
          {
            providerId: provider.id,
            errorCode: classified.code,
            retryable: false,
            retryableOnSubmit: false,
            retryableOnPoll: classified.retryableOnPoll,
            needsReconcile: timedOut,
            retryAfterSec: classified.retryAfterSec,
          },
        );
      }

      if (!response.ok) {
        const errBody = await readSafeErrorText(response);
        const retryAfter = response.headers.get("retry-after");
        const classified = classifyVideoProviderFailure({
          errorMessage: `HTTP ${response.status}${retryAfter ? ` retry-after=${retryAfter}` : ""}: ${errBody}`,
          operationKind: "submit",
        });
        throw new VideoGenExecutionError(
          `[${classified.code}] HTTP video submit '${provider.id}' returned HTTP ${response.status}.`,
          {
            providerId: provider.id,
            errorCode: classified.code,
            retryable: classified.retryableOnSubmit,
            retryableOnSubmit: classified.retryableOnSubmit,
            retryableOnPoll: classified.retryableOnPoll,
            needsReconcile: classified.needsReconcile,
            retryAfterSec: classified.retryAfterSec,
          },
        );
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.startsWith("video/")) {
        await saveBinaryAndVerifyVideo(
          Buffer.from(await response.arrayBuffer()),
          input.outputPath,
          provider.id,
        );
        return {
          providerId: provider.id,
          model,
          status: "succeeded",
          outputPath: input.outputPath,
        };
      }

      const payload = await response.json();
      const envMeta = extractHttpVideoEnvelope(payload);
      const downloadSignal = combineSignals(timeoutMs, input.signal);

      if (envMeta.b64Video) {
        await saveBinaryAndVerifyVideo(
          Buffer.from(envMeta.b64Video, "base64"),
          input.outputPath,
          provider.id,
          envMeta.jobId,
        );
        return {
          providerId: provider.id,
          model,
          status: "succeeded",
          outputPath: input.outputPath,
          ...(envMeta.jobId ? { jobId: envMeta.jobId } : {}),
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
        };
      }
      if (envMeta.videoUrl) {
        await downloadVideoToOutput({
          provider,
          apiKey,
          targetUrl: envMeta.videoUrl,
          sendAuth: false,
          outputPath: input.outputPath,
          jobId: envMeta.jobId,
          signal: downloadSignal,
        });
        return {
          providerId: provider.id,
          model,
          status: "succeeded",
          outputPath: input.outputPath,
          videoUrl: envMeta.videoUrl,
          ...(envMeta.jobId ? { jobId: envMeta.jobId } : {}),
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
        };
      }

      if (!envMeta.jobId) {
        throw new VideoGenExecutionError(
          `HTTP video provider '${provider.id}' returned neither video URL/bytes nor a job id.`,
          { providerId: provider.id, errorCode: "PROVIDER_ERROR", retryable: false },
        );
      }

      if (envMeta.status && TERMINAL_FAILED_STATUSES.has(envMeta.status)) {
        throw new VideoGenExecutionError(
          `HTTP video provider '${provider.id}' job '${envMeta.jobId}' failed: ${envMeta.errorMessage ?? envMeta.status}`,
          {
            providerId: provider.id,
            jobId: envMeta.jobId,
            errorCode: "PROVIDER_ERROR",
            retryable: false,
          },
        );
      }

      if (input.poll === false) {
        return {
          providerId: provider.id,
          model,
          jobId: envMeta.jobId,
          status:
            envMeta.status === "running" || envMeta.status === "in_progress" ? "running" : "queued",
          outputPath: input.outputPath,
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
        };
      }

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await delay(pollIntervalMs, undefined, { signal: downloadSignal });
        const polled = await this.pollStatus!(provider, envMeta.jobId, env, input.outputPath, {
          signal: downloadSignal,
        });
        if (polled.status === "succeeded") return { ...polled, model: polled.model ?? model };
        if (polled.status === "failed") {
          throw new VideoGenExecutionError(
            `HTTP video provider '${provider.id}' job '${envMeta.jobId}' failed: ${polled.logs ?? "remote failure"}`,
            {
              providerId: provider.id,
              jobId: envMeta.jobId,
              errorCode: "PROVIDER_ERROR",
              retryable: false,
            },
          );
        }
      }

      throw new VideoGenExecutionError(
        `[TIMEOUT] HTTP video provider '${provider.id}' job '${envMeta.jobId}' still running after ${Math.round(timeoutMs / 1000)}s.`,
        {
          providerId: provider.id,
          jobId: envMeta.jobId,
          errorCode: "TIMEOUT",
          providerStatus: "running",
          needsReconcile: true,
          retryable: false,
          retryableOnPoll: true,
        },
      );
    },

    async cancelRemote(provider, jobId, env, opts) {
      const cancelTemplate = provider.cancelPathTemplate?.trim();
      if (!cancelTemplate) {
        return {
          supported: false,
          cancelled: false,
          detail: `HTTP video provider '${provider.id}' has no cancelPathTemplate configured; local tracking marked cancelled only.`,
        };
      }
      const { baseUrl, apiKey } = assertProviderReady(provider, env);
      const cancelUrl = buildJobUrl(baseUrl, cancelTemplate, jobId);
      const res = await fetch(cancelUrl, {
        method: "DELETE",
        headers: buildAuthHeaders(provider, apiKey),
        signal: combineSignals(30_000, opts?.signal),
      });
      return {
        supported: true,
        cancelled: res.ok,
        detail: res.ok
          ? `Cancelled remote job '${jobId}' via ${cancelTemplate}.`
          : `Remote cancel returned HTTP ${res.status}.`,
      };
    },
  };
}
