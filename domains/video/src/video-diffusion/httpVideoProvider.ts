import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  computeFullJitterBackoffMs,
  DataUrlCache,
  parseRetryAfterMs,
  sharedFetch,
} from "../../../../platform/core/httpResilience.js";
import { runFfmpegSync } from "../../../../platform/drivers/ffmpegDriver.js";
import { prepareVisionAttachment } from "../../../../platform/media-utils/imageAttachmentPrep.js";
import type { VideoProviderPlugin } from "../shared/contracts/index.js";
import { probeMedia } from "../shared/mediaProbe.js";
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
const MAX_FRAME_BYTES_WITHOUT_REENCODE = 400 * 1024;
const FRAME_MAX_EDGE = 1920;
const FRAME_QUALITY = 90;
const frameDataUrlCache = new DataUrlCache();
const FIRST_FRAME_ROLES = ["first_frame", "subject_image"];
const LAST_FRAME_ROLES = ["last_frame"];

type HttpVideoProviderOptions = VideoProviderPlugin & { supportsWebpInput?: boolean };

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
const QUEUED_STATUSES = new Set(["queued", "pending", "submitted"]);
const RUNNING_STATUSES = new Set(["running", "in_progress", "processing"]);
const ACTIVE_STATUSES = new Set([...QUEUED_STATUSES, ...RUNNING_STATUSES]);
const PRE_RESPONSE_NETWORK_ERROR =
  /\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UND_ERR_CONNECT_TIMEOUT)\b/i;
const AMBIGUOUS_SUBMIT_ERROR = /\b(?:UND_ERR_HEADERS_TIMEOUT|AbortError|TimeoutError)\b/i;
const TRANSIENT_GET_ERROR =
  /\b(?:fetch failed|terminated|socket hang up|EPIPE|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|TimeoutError)\b/i;
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);

type HttpVideoPollOptions = NonNullable<
  Parameters<NonNullable<VideoGenProviderModule["pollStatus"]>>[4]
> & { hasLastFrame?: boolean; createDownloadSignal?: () => AbortSignal };

interface HttpVideoProviderModule extends VideoGenProviderModule {
  pollStatus(
    provider: VideoProviderPlugin,
    jobId: string,
    env?: NodeJS.ProcessEnv,
    outputPath?: string,
    options?: HttpVideoPollOptions,
  ): Promise<VideoGenJobResult & { progress?: number; retryAfterMs?: number }>;
}

export function formatFetchErrorWithCause(err: unknown): string {
  const seen = new Set<unknown>();
  const descriptions: string[] = [];
  let current = err;
  for (let depth = 0; depth <= 4 && current != null && !seen.has(current); depth++) {
    seen.add(current);
    const record = asRecord(current);
    const message = pickString(record, ["message"]);
    const name = pickString(record, ["name"]);
    const details = [record?.code, record?.syscall, record?.hostname, record?.errno].flatMap(
      (part) => {
        if (typeof part !== "string" && typeof part !== "number") return [];
        const detail = String(part).trim();
        return detail && !message?.includes(detail) ? [detail] : [];
      },
    );
    if (name && (!message || (name !== "Error" && name !== "TypeError"))) details.push(name);
    if (message) details.push(message);
    if (details.length > 0) descriptions.push(details.join(" "));
    else if (!record) descriptions.push(String(current));
    current = record?.cause;
  }
  const [message, ...causes] = descriptions;
  return [message ?? String(err), ...causes.map((cause) => `[cause: ${cause}]`)].join(" ");
}

function isSafePreResponseNetworkError(err: unknown): boolean {
  const formatted = formatFetchErrorWithCause(err);
  return PRE_RESPONSE_NETWORK_ERROR.test(formatted) && !AMBIGUOUS_SUBMIT_ERROR.test(formatted);
}

function retryAfterSeconds(header: string | null): number | undefined {
  const retryAfterMs = parseRetryAfterMs(header);
  return retryAfterMs === undefined ? undefined : retryAfterMs / 1000;
}

async function fetchVideoGet<T>(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  read: (response: Response) => Promise<T>,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let retryAfterMs: number | undefined;
    try {
      const response = await sharedFetch(url, { method: "GET", headers, signal });
      if (response.ok) return { ok: true, data: await read(response) };
      if (attempt >= 2 || !TRANSIENT_HTTP_STATUSES.has(response.status)) {
        return { ok: false, response };
      }
      retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      await response.body?.cancel().catch(() => {});
    } catch (err) {
      const formatted = formatFetchErrorWithCause(err);
      if (
        attempt >= 2 ||
        signal.aborted ||
        /\bAbortError\b/i.test(formatted) ||
        !(PRE_RESPONSE_NETWORK_ERROR.test(formatted) || TRANSIENT_GET_ERROR.test(formatted))
      ) {
        throw err;
      }
    }
    await delay(retryAfterMs ?? computeFullJitterBackoffMs(attempt), undefined, { signal });
  }
}

function videoGetError(
  err: unknown,
  providerId: string,
  jobId: string | undefined,
  operation: "poll" | "download",
): VideoGenExecutionError {
  const message = formatFetchErrorWithCause(err);
  const classified = classifyVideoProviderFailure({
    errorMessage: message,
    timedOut: AMBIGUOUS_SUBMIT_ERROR.test(message),
    operationKind: operation === "poll" ? "poll" : "read",
  });
  return new VideoGenExecutionError(
    `[${classified.code}] HTTP video ${operation} '${providerId}' failed: ${message}`,
    {
      providerId,
      jobId,
      errorCode: classified.code,
      retryable: classified.retryableOnPoll,
      retryableOnSubmit: false,
      retryableOnPoll: classified.retryableOnPoll,
      retryAfterSec: classified.retryAfterSec,
    },
  );
}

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
  const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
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
  workRef?: string;
  status?: string;
  videoUrl?: string;
  b64Video?: string;
  errorMessage?: string;
  seed?: number;
  apiPrompt?: string;
  queueElapsed?: number;
  updatedAt?: string | number;
  progress?: number;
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
  const workRef =
    pickString(root, ["work_ref", "workRef", "work_id", "workId"]) ??
    pickString(dataObj, ["work_ref", "workRef", "work_id", "workId"]);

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

  const apiPrompt =
    pickString(root, ["api_prompt", "revised_prompt"]) ??
    pickString(dataObj, ["api_prompt", "revised_prompt"]) ??
    pickString(firstDataItem, ["api_prompt", "revised_prompt"]) ??
    pickString(outputObj, ["api_prompt", "revised_prompt"]);
  const queueElapsedRaw =
    root.queue_elapsed ??
    root.queueElapsed ??
    dataObj?.queue_elapsed ??
    dataObj?.queueElapsed ??
    firstDataItem?.queue_elapsed ??
    firstDataItem?.queueElapsed ??
    outputObj?.queue_elapsed ??
    outputObj?.queueElapsed;
  const queueElapsed =
    typeof queueElapsedRaw === "number" && Number.isFinite(queueElapsedRaw)
      ? queueElapsedRaw
      : typeof queueElapsedRaw === "string" &&
          queueElapsedRaw.trim() &&
          Number.isFinite(Number(queueElapsedRaw))
        ? Number(queueElapsedRaw)
        : undefined;
  const updatedAt =
    root.updated_at ??
    root.updatedAt ??
    dataObj?.updated_at ??
    dataObj?.updatedAt ??
    firstDataItem?.updated_at ??
    firstDataItem?.updatedAt ??
    outputObj?.updated_at ??
    outputObj?.updatedAt;
  const progressRaw =
    root.progress ?? dataObj?.progress ?? firstDataItem?.progress ?? outputObj?.progress;
  const progress =
    typeof progressRaw === "number" && Number.isFinite(progressRaw)
      ? progressRaw
      : typeof progressRaw === "string" &&
          progressRaw.trim() &&
          Number.isFinite(Number(progressRaw))
        ? Number(progressRaw)
        : undefined;

  return {
    jobId,
    ...(workRef ? { workRef } : {}),
    status: rawStatus?.toLowerCase(),
    videoUrl: videoUrl && /^https?:\/\//i.test(videoUrl) ? videoUrl : undefined,
    b64Video,
    errorMessage,
    seed,
    apiPrompt,
    queueElapsed,
    updatedAt:
      typeof updatedAt === "string" || typeof updatedAt === "number" ? updatedAt : undefined,
    progress,
  };
}

export function detectServerIgnoredFirstFrame(
  mode: VideoGenJobInput["mode"],
  hasFirstFrame: boolean,
  apiPrompt?: string,
  hasLastFrame = false,
): boolean {
  const requestedAnchor =
    (mode === "i2v" && hasFirstFrame) || (mode === "first_last" && (hasFirstFrame || hasLastFrame));
  return (
    requestedAnchor &&
    Boolean(
      apiPrompt &&
        /全新文生视频|纯文本全新生成|严禁参考任何历史图片|text[- ]to[- ]video\s+only|\btext[- ]only\b/i.test(
          apiPrompt,
        ),
    )
  );
}

function buildFirstFrameWarning(hasFirstFrame: boolean, hasLastFrame: boolean): string {
  const anchor = hasFirstFrame
    ? hasLastFrame
      ? "first and last frames"
      : "first frame"
    : "last frame";
  return `Upstream video provider ignored the supplied ${anchor} and reported a text-to-video-only prompt.`;
}

function createFrameStagingDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agentforge-video-frame-"));
}

function cleanupFrameStagingDir(stagingDir: string | undefined): void {
  if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
}

function prepareLocalFramePath(
  filePath: string,
  stagingDir: string,
  transcodeWebp: boolean,
): string {
  const resolved = path.resolve(filePath);
  if (transcodeWebp) {
    const target = path.join(stagingDir, `anchor-${randomUUID()}.jpg`);
    const result = runFfmpegSync(
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-i",
        resolved,
        "-frames:v",
        "1",
        "-update",
        "1",
        "-vf",
        `scale='min(${FRAME_MAX_EDGE},iw)':'min(${FRAME_MAX_EDGE},ih)':force_original_aspect_ratio=decrease`,
        "-q:v",
        "3",
        target,
      ],
      { timeoutMs: 25_000 },
    );
    if (result.status !== 0 || !fs.statSync(target, { throwIfNoEntry: false })?.size) {
      throw new Error(`FFmpeg could not transcode the WebP video anchor '${resolved}' to JPEG.`, {
        cause: result.error ?? result.stderr?.toString().trim(),
      });
    }
    return target;
  }
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size <= MAX_FRAME_BYTES_WITHOUT_REENCODE) return resolved;
  return prepareVisionAttachment(resolved, {
    stagingDir,
    maxEdge: FRAME_MAX_EDGE,
    quality: FRAME_QUALITY,
    maxBytesWithoutReencode: MAX_FRAME_BYTES_WITHOUT_REENCODE,
  }).preparedPath;
}

function shouldTranscodeWebp(provider: HttpVideoProviderOptions, filePath: string): boolean {
  return provider.supportsWebpInput !== true && path.extname(filePath).toLowerCase() === ".webp";
}

function encodeLocalImageAsDataUrl(
  filePath: string,
  stagingDir: string,
  provider: HttpVideoProviderOptions,
): string {
  const resolved = path.resolve(filePath);
  const sourceBytes = fs.readFileSync(resolved);
  const sourceMime = IMAGE_MIME_BY_EXT[path.extname(resolved).toLowerCase()] ?? "image/png";
  const hash = createHash("sha256").update(sourceBytes).digest("hex");
  const transcodeWebp = shouldTranscodeWebp(provider, resolved);
  const key = `${hash}:${FRAME_MAX_EDGE}:${FRAME_QUALITY}:${sourceMime}:${transcodeWebp}`;
  const cached = frameDataUrlCache.get(key);
  if (cached !== undefined) return cached;

  const preparedPath = prepareLocalFramePath(resolved, stagingDir, transcodeWebp);
  const ext = path.extname(preparedPath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext] ?? "image/png";
  const bytes = preparedPath === resolved ? sourceBytes : fs.readFileSync(preparedPath);
  const dataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
  frameDataUrlCache.set(key, dataUrl);
  return dataUrl;
}

function findReference(
  input: VideoGenJobInput,
  roles: readonly string[],
): { url?: string; path?: string } | undefined {
  const urlHit = input.referenceUrls?.find((r) => roles.includes(r.role.toLowerCase()));
  if (urlHit?.url) return { url: urlHit.url };
  const pathHit = input.referencePaths?.find((r) => roles.includes(r.role.toLowerCase()));
  if (pathHit?.path && fs.statSync(pathHit.path, { throwIfNoEntry: false })?.isFile()) {
    return { path: pathHit.path };
  }
  return undefined;
}

function resolveLastFrameReference(
  provider: VideoProviderPlugin,
  input: VideoGenJobInput,
): { reference?: ReturnType<typeof findReference>; warning?: string } {
  if (provider.supportsLastFrameDataUrl !== false) {
    return { reference: findReference(input, LAST_FRAME_ROLES) };
  }
  const remote = input.referenceUrls?.find(
    (ref) => LAST_FRAME_ROLES.includes(ref.role.toLowerCase()) && /^https?:\/\//i.test(ref.url),
  );
  if (remote) return { reference: { url: remote.url } };
  const message = `HTTP video provider '${provider.id}' requires a remote HTTP(S) URL for last_frame.`;
  if (input.mode === "first_last") {
    throw new VideoGenExecutionError(message, {
      providerId: provider.id,
      errorCode: "PROVIDER_ERROR",
      retryable: false,
    });
  }
  const hasLastFrame = [...(input.referenceUrls ?? []), ...(input.referencePaths ?? [])].some(
    (ref) => LAST_FRAME_ROLES.includes(ref.role.toLowerCase()),
  );
  return hasLastFrame ? { warning: `Dropped last_frame. ${message}` } : {};
}

export function buildHttpVideoRequestPayload(
  provider: HttpVideoProviderOptions,
  input: VideoGenJobInput,
  model: string,
): Record<string, unknown> {
  const stagingDir = createFrameStagingDir();
  try {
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
        !provider.supportedDurations.some(
          (allowed) => Math.abs(allowed - input.durationSec!) <= 0.01,
        )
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
    if (
      input.seed !== undefined &&
      Number.isFinite(input.seed) &&
      provider.supportsSeed !== false
    ) {
      body.seed = input.seed;
    }
    if (input.generateAudio !== undefined || input.enableAudio !== undefined) {
      body.enable_audio = input.enableAudio ?? input.generateAudio;
    }

    const firstRef = findReference(input, FIRST_FRAME_ROLES);
    const { reference: lastRef } = resolveLastFrameReference(provider, input);
    const firstFrame =
      firstRef?.url ??
      (firstRef?.path ? encodeLocalImageAsDataUrl(firstRef.path, stagingDir, provider) : undefined);
    const lastFrame =
      lastRef?.url ??
      (lastRef?.path ? encodeLocalImageAsDataUrl(lastRef.path, stagingDir, provider) : undefined);
    if (firstFrame) {
      const firstFrameField = provider.firstFrameField ?? "input_reference";
      if (firstFrameField === "input_reference" || firstFrameField === "both") {
        body.input_reference = firstFrame;
      }
      if (firstFrameField === "first_frame_image" || firstFrameField === "both") {
        body.first_frame_image = firstFrame;
      }
    }
    if (lastFrame) {
      body[provider.lastFrameField ?? "last_frame_image"] = lastFrame;
    }
    const videoUrlRef = input.referenceUrls?.find((r) =>
      ["pacing_video", "motion_video", "video"].includes(r.role.toLowerCase()),
    );
    if (videoUrlRef?.url) {
      body.reference_video_url = videoUrlRef.url;
    }
    return body;
  } finally {
    cleanupFrameStagingDir(stagingDir);
  }
}

export function buildHttpVideoMultipartFormData(
  provider: HttpVideoProviderOptions,
  input: VideoGenJobInput,
  model: string,
): { formData: FormData; cleanup: () => void } {
  const stagingDir = createFrameStagingDir();
  try {
    const formData = new FormData();
    formData.append("model", model);
    formData.append("prompt", input.prompt);
    if (input.negativePrompt?.trim() && provider.negativeCharLimit !== 0) {
      formData.append("negative_prompt", input.negativePrompt.trim());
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
        !provider.supportedDurations.some(
          (allowed) => Math.abs(allowed - input.durationSec!) <= 0.01,
        )
      ) {
        throw new VideoGenExecutionError(
          `HTTP video provider '${provider.id}' supports only durations [${provider.supportedDurations.join(", ")}]s (got ${input.durationSec}s).`,
          { providerId: provider.id, errorCode: "PROVIDER_ERROR", retryable: false },
        );
      }
      formData.append("seconds", String(Math.max(1, Math.round(input.durationSec))));
    }
    if (input.aspectRatio?.trim()) formData.append("aspect_ratio", input.aspectRatio.trim());
    const effectiveResolution =
      input.resolution ??
      (input.draftOnly
        ? (provider.defaultDraftResolution ?? "480p")
        : (provider.defaultFinalResolution ?? undefined));
    if (effectiveResolution) formData.append("resolution", effectiveResolution);
    if (
      input.seed !== undefined &&
      Number.isFinite(input.seed) &&
      provider.supportsSeed !== false
    ) {
      formData.append("seed", String(input.seed));
    }
    if (input.generateAudio !== undefined || input.enableAudio !== undefined) {
      formData.append("enable_audio", String(input.enableAudio ?? input.generateAudio));
    }

    const attachRef = (fieldNames: string[], ref: { url?: string; path?: string } | undefined) => {
      if (!ref) return;
      if (ref.path) {
        const preparedPath = prepareLocalFramePath(
          ref.path,
          stagingDir,
          shouldTranscodeWebp(provider, ref.path),
        );
        const ext = path.extname(preparedPath).toLowerCase() || ".png";
        const mime = IMAGE_MIME_BY_EXT[ext] ?? "image/png";
        const bytes = fs.readFileSync(preparedPath);
        const blob = new Blob([bytes], { type: mime });
        for (const fieldName of fieldNames) {
          formData.append(fieldName, blob, `${fieldName}${ext}`);
        }
      } else if (ref.url) {
        for (const fieldName of fieldNames) formData.append(fieldName, ref.url);
      }
    };
    const firstFrameField = provider.firstFrameField ?? "input_reference";
    const { reference: lastRef } = resolveLastFrameReference(provider, input);
    attachRef(
      firstFrameField === "both" ? ["input_reference", "first_frame_image"] : [firstFrameField],
      findReference(input, FIRST_FRAME_ROLES),
    );
    attachRef([provider.lastFrameField ?? "last_frame_image"], lastRef);
    return { formData, cleanup: () => cleanupFrameStagingDir(stagingDir) };
  } catch (err) {
    cleanupFrameStagingDir(stagingDir);
    throw err;
  }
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
  const downloaded = await fetchVideoGet(input.targetUrl, headers, input.signal, (res) =>
    res.arrayBuffer(),
  ).catch((err: unknown) => {
    throw videoGetError(err, input.provider.id, input.jobId, "download");
  });
  if (!downloaded.ok) {
    const res = downloaded.response;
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
        retryAfterSec:
          retryAfterSeconds(res.headers.get("retry-after")) ?? classified.retryAfterSec,
      },
    );
  }
  const bytes = Buffer.from(downloaded.data);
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

const RESOLUTION_MIN_HEIGHT: Record<string, number> = {
  "480p": 480,
  "720p": 720,
  "1080p": 1080,
  "2k": 1440,
  "4k": 2160,
};

export function evaluateQueueStall(input: {
  status: VideoGenJobResult["status"];
  submittedAtMs?: number;
  nowMs?: number;
  upstreamQueueElapsedSec?: number;
  queueTimeoutSec: number;
}): { stalled: boolean; queueElapsedSec?: number } {
  const localElapsedSec =
    input.submittedAtMs !== undefined && Number.isFinite(input.submittedAtMs)
      ? Math.max(0, Math.round(((input.nowMs ?? Date.now()) - input.submittedAtMs) / 1000))
      : undefined;
  const queueElapsedSec =
    input.upstreamQueueElapsedSec !== undefined && input.upstreamQueueElapsedSec > 0
      ? input.upstreamQueueElapsedSec
      : (localElapsedSec ?? input.upstreamQueueElapsedSec);
  const stalled =
    input.status === "queued" &&
    queueElapsedSec !== undefined &&
    queueElapsedSec > input.queueTimeoutSec;
  return { stalled, queueElapsedSec };
}

function probeDownloadedResolution(
  outputPath: string,
  requestedResolution?: string,
): {
  actualWidth?: number;
  actualHeight?: number;
  resolutionDowngraded?: boolean;
  warnings?: string[];
} {
  try {
    const probed = probeMedia(outputPath);
    if (!(probed.width > 0 && probed.height > 0)) return {};
    const targetH = requestedResolution
      ? RESOLUTION_MIN_HEIGHT[requestedResolution.toLowerCase()]
      : undefined;
    const resolutionDowngraded = targetH !== undefined && probed.height < Math.round(targetH * 0.9);
    return {
      actualWidth: probed.width,
      actualHeight: probed.height,
      ...(resolutionDowngraded
        ? {
            resolutionDowngraded: true,
            warnings: [
              `Provider returned ${probed.width}x${probed.height} despite requested resolution '${requestedResolution}'.`,
            ],
          }
        : {}),
    };
  } catch {
    // Non-fatal: synthetic unit test fixtures may write minimal headers without decodable streams.
    return {};
  }
}

export function createHttpApiVideoProviderModule(
  options: { id?: string; pollIntervalMs?: number } = {},
): HttpVideoProviderModule {
  const pollIntervalMs = Math.max(20, Math.min(8_000, options.pollIntervalMs ?? 2_000));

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
      const signal = combineSignals(opts?.timeoutMs ?? provider.timeoutSec * 1000, opts?.signal);
      const polled = await fetchVideoGet(
        statusUrl,
        buildAuthHeaders(provider, apiKey),
        signal,
        async (
          res,
        ): Promise<{ video: ArrayBuffer } | { payload: unknown; retryAfter: string | null }> => {
          const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
          if (contentType.startsWith("video/") && outputPath) {
            return { video: await res.arrayBuffer() };
          }
          return { payload: await res.json(), retryAfter: res.headers.get("retry-after") };
        },
      ).catch((err: unknown) => {
        throw videoGetError(err, provider.id, jobId, "poll");
      });
      if (!polled.ok) {
        const res = polled.response;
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
            retryAfterSec: retryAfterSeconds(retryAfter) ?? classified.retryAfterSec,
          },
        );
      }

      if ("video" in polled.data && outputPath) {
        await saveBinaryAndVerifyVideo(
          Buffer.from(polled.data.video),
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

      const payload = "payload" in polled.data ? polled.data.payload : undefined;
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
      const hasFirstFrame = opts?.hasFirstFrame === true;
      const hasLastFrame = opts?.hasLastFrame === true;
      const ignoredOnPoll =
        opts?.mode !== undefined &&
        detectServerIgnoredFirstFrame(opts.mode, hasFirstFrame, envMeta.apiPrompt, hasLastFrame);
      const anchorWarning = ignoredOnPoll
        ? {
            serverIgnoredFirstFrame: true,
            warnings: [buildFirstFrameWarning(hasFirstFrame, hasLastFrame)],
          }
        : {};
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
            signal: opts?.createDownloadSignal?.() ?? signal,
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
            signal: opts?.createDownloadSignal?.() ?? signal,
          });
        }
        const probedRes = probeDownloadedResolution(outputPath, opts?.requestedResolution);
        const warnings = [...(anchorWarning.warnings ?? []), ...(probedRes.warnings ?? [])];
        return {
          providerId: provider.id,
          jobId: envMeta.jobId ?? jobId,
          status: "succeeded",
          outputPath,
          ...(envMeta.workRef ? { workRef: envMeta.workRef } : {}),
          ...(envMeta.videoUrl ? { videoUrl: envMeta.videoUrl } : {}),
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
          ...(envMeta.queueElapsed !== undefined ? { queueElapsedSec: envMeta.queueElapsed } : {}),
          ...(probedRes.actualWidth !== undefined ? { actualWidth: probedRes.actualWidth } : {}),
          ...(probedRes.actualHeight !== undefined ? { actualHeight: probedRes.actualHeight } : {}),
          ...(probedRes.resolutionDowngraded ? { resolutionDowngraded: true } : {}),
          ...(anchorWarning.serverIgnoredFirstFrame ? { serverIgnoredFirstFrame: true } : {}),
          ...(warnings.length ? { warnings } : {}),
        };
      }

      const status: VideoGenJobResult["status"] = ACTIVE_STATUSES.has(rawStatus)
        ? QUEUED_STATUSES.has(rawStatus)
          ? "queued"
          : "running"
        : done
          ? "succeeded"
          : "running";
      const queueTimeoutSec = provider.queueTimeoutSec ?? provider.queueStallTimeoutSec ?? 480;
      const stallCheck = evaluateQueueStall({
        status,
        submittedAtMs: opts?.submittedAtMs,
        upstreamQueueElapsedSec: envMeta.queueElapsed,
        queueTimeoutSec,
      });
      if (stallCheck.stalled) {
        throw new VideoGenExecutionError(
          `[UPSTREAM_QUEUE_STALLED] HTTP video provider '${provider.id}' job '${envMeta.jobId ?? jobId}' remained queued for ${stallCheck.queueElapsedSec}s (limit ${queueTimeoutSec}s).`,
          {
            providerId: provider.id,
            jobId: envMeta.jobId ?? jobId,
            errorCode: "TIMEOUT",
            providerStatus: "queued",
            needsReconcile: true,
            retryable: false,
            retryableOnPoll: false,
          },
        );
      }
      const retryAfterMs = parseRetryAfterMs(
        "retryAfter" in polled.data ? polled.data.retryAfter : undefined,
      );
      return {
        providerId: provider.id,
        jobId: envMeta.jobId ?? jobId,
        status,
        ...(envMeta.workRef ? { workRef: envMeta.workRef } : {}),
        ...(envMeta.videoUrl ? { videoUrl: envMeta.videoUrl } : {}),
        ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
        ...(stallCheck.queueElapsedSec !== undefined
          ? { queueElapsedSec: stallCheck.queueElapsedSec }
          : {}),
        ...(envMeta.progress !== undefined ? { progress: envMeta.progress } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...anchorWarning,
      };
    },

    async generate(provider, input, env) {
      const { baseUrl, apiKey, model } = assertProviderReady(provider, env, input.model);
      const endpointPath = provider.endpointPath?.trim() || "/videos";
      const submitUrl = resolveHttpApiEndpointUrl(baseUrl, endpointPath);
      const hasFirstFrame = Boolean(findReference(input, FIRST_FRAME_ROLES));
      const { reference: lastRef, warning: lastFrameWarning } = resolveLastFrameReference(
        provider,
        input,
      );
      const hasLastFrame = input.mode === "first_last" && Boolean(lastRef);
      const submitTimeoutMs =
        (provider.submitTimeoutSec ?? Math.min(provider.timeoutSec, 120)) * 1000;
      const queueTimeoutMs =
        (provider.queueTimeoutSec ?? provider.queueStallTimeoutSec ?? 480) * 1000;
      const renderTimeoutMs =
        (provider.renderTimeoutSec ?? input.pollTimeoutSec ?? provider.timeoutSec) * 1000;
      const runningStallTimeoutMs =
        (provider.runningStallTimeoutSec ??
          Math.min(provider.renderTimeoutSec ?? provider.timeoutSec ?? 480, 240)) * 1000;
      const submitSignal = combineSignals(submitTimeoutMs, input.signal);
      const createDownloadSignal = () => combineSignals(renderTimeoutMs, input.signal);

      let response: Response;
      const headers = buildAuthHeaders(provider, apiKey);
      const multipart =
        provider.requestFormat === "multipart"
          ? buildHttpVideoMultipartFormData(provider, input, model)
          : undefined;
      const body =
        multipart?.formData ?? JSON.stringify(buildHttpVideoRequestPayload(provider, input, model));
      try {
        if (!multipart) headers["Content-Type"] = "application/json";
        for (let attempt = 0; ; attempt++) {
          submitSignal.throwIfAborted();
          try {
            response = await sharedFetch(submitUrl, {
              method: "POST",
              headers,
              body,
              signal: submitSignal,
            });
            break;
          } catch (err) {
            if (attempt >= 1 || submitSignal.aborted || !isSafePreResponseNetworkError(err)) {
              throw err;
            }
          }
          await delay(400, undefined, { signal: submitSignal });
        }
      } catch (err) {
        const message = formatFetchErrorWithCause(err);
        const timedOut = submitSignal.aborted || AMBIGUOUS_SUBMIT_ERROR.test(message);
        const classified = classifyVideoProviderFailure({
          errorMessage: message,
          timedOut,
          operationKind: "submit",
        });
        throw new VideoGenExecutionError(
          `[${classified.code}] HTTP video submit '${provider.id}' failed: ${message}`,
          {
            providerId: provider.id,
            errorCode: classified.code,
            retryable: false,
            retryableOnSubmit: false,
            retryableOnPoll: classified.retryableOnPoll,
            needsReconcile: timedOut || !isSafePreResponseNetworkError(err),
            retryAfterSec: classified.retryAfterSec,
          },
        );
      } finally {
        multipart?.cleanup();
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
            retryAfterSec: retryAfterSeconds(retryAfter) ?? classified.retryAfterSec,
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
          ...(lastFrameWarning ? { warnings: [lastFrameWarning] } : {}),
        };
      }

      const payload = await response.json();
      const envMeta = extractHttpVideoEnvelope(payload);
      const serverIgnoredFirstFrameInitial = detectServerIgnoredFirstFrame(
        input.mode,
        hasFirstFrame,
        envMeta.apiPrompt,
        hasLastFrame,
      );
      const firstFrameWarning = buildFirstFrameWarning(hasFirstFrame, hasLastFrame);
      const submitWarnings = [
        ...(lastFrameWarning ? [lastFrameWarning] : []),
        ...(serverIgnoredFirstFrameInitial ? [firstFrameWarning] : []),
      ];
      const anchorWarning = {
        ...(serverIgnoredFirstFrameInitial ? { serverIgnoredFirstFrame: true } : {}),
        ...(submitWarnings.length ? { warnings: submitWarnings } : {}),
      };

      if (!envMeta.jobId && !envMeta.b64Video && !envMeta.videoUrl) {
        throw new VideoGenExecutionError(
          `HTTP video provider '${provider.id}' returned neither video URL/bytes nor a job id.`,
          { providerId: provider.id, errorCode: "PROVIDER_ERROR", retryable: false },
        );
      }

      if (envMeta.status && TERMINAL_FAILED_STATUSES.has(envMeta.status)) {
        throw new VideoGenExecutionError(
          `HTTP video provider '${provider.id}' job '${envMeta.jobId ?? "unknown"}' failed: ${envMeta.errorMessage ?? envMeta.status}`,
          {
            providerId: provider.id,
            jobId: envMeta.jobId,
            providerStatus: "failed",
            errorCode: "PROVIDER_ERROR",
            retryable: false,
          },
        );
      }
      if (envMeta.jobId) {
        input.onSubmitted?.({
          providerJobId: envMeta.jobId,
          ...(envMeta.workRef ? { workRef: envMeta.workRef } : {}),
        });
      }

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
          ...(envMeta.workRef ? { workRef: envMeta.workRef } : {}),
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
          ...anchorWarning,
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
          signal: createDownloadSignal(),
        });
        return {
          providerId: provider.id,
          model,
          status: "succeeded",
          outputPath: input.outputPath,
          videoUrl: envMeta.videoUrl,
          ...(envMeta.jobId ? { jobId: envMeta.jobId } : {}),
          ...(envMeta.workRef ? { workRef: envMeta.workRef } : {}),
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
          ...anchorWarning,
        };
      }

      if (!envMeta.jobId) {
        throw new VideoGenExecutionError(
          `HTTP video provider '${provider.id}' returned neither video URL/bytes nor a job id.`,
          { providerId: provider.id, errorCode: "PROVIDER_ERROR", retryable: false },
        );
      }

      if (input.poll === false) {
        return {
          providerId: provider.id,
          model,
          jobId: envMeta.jobId,
          status: RUNNING_STATUSES.has(envMeta.status ?? "") ? "running" : "queued",
          outputPath: input.outputPath,
          ...(envMeta.workRef ? { workRef: envMeta.workRef } : {}),
          ...(envMeta.seed !== undefined ? { seed: envMeta.seed } : {}),
          ...(envMeta.queueElapsed !== undefined ? { queueElapsedSec: envMeta.queueElapsed } : {}),
          ...anchorWarning,
        };
      }

      const pollStartMs = Date.now();
      const initiallyRunning = RUNNING_STATUSES.has(envMeta.status ?? "");
      let queuedTotalStartMs = initiallyRunning ? undefined : pollStartMs;
      let queuedStallStartMs = queuedTotalStartMs;
      let renderStartMs = initiallyRunning ? pollStartMs : undefined;
      let lastRunningProgress =
        initiallyRunning && typeof envMeta.progress === "number" ? envMeta.progress : undefined;
      let lastRunningQueueElapsed =
        initiallyRunning && typeof envMeta.queueElapsed === "number"
          ? envMeta.queueElapsed
          : undefined;
      let runningStallStartMs = lastRunningProgress !== undefined ? pollStartMs : undefined;
      let lastProgress = envMeta.progress;
      let pollAttempt = 0;
      let retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      let sawIgnoredFirstFrame = serverIgnoredFirstFrameInitial;
      const minPollDelayMs = Math.floor(pollIntervalMs / 2);
      while (true) {
        input.signal?.throwIfAborted();
        const now = Date.now();
        const renderDeadline = (renderStartMs ?? now) + renderTimeoutMs;
        const deadline =
          queuedStallStartMs !== undefined
            ? queuedStallStartMs + queueTimeoutMs
            : runningStallStartMs !== undefined
              ? Math.min(renderDeadline, runningStallStartMs + runningStallTimeoutMs)
              : renderDeadline;
        const remainingMs = deadline - now;
        if (remainingMs <= 0) break;

        const pollDelayMs = Math.max(
          retryAfterMs ?? 0,
          minPollDelayMs +
            computeFullJitterBackoffMs(pollAttempt, {
              baseMs: pollIntervalMs,
              maxMs: 8_000 - minPollDelayMs,
            }),
        );
        await delay(Math.min(pollDelayMs, remainingMs), undefined, { signal: input.signal });
        const pollTimeoutMs = deadline - Date.now();
        if (pollTimeoutMs <= 0) break;

        let polled: Awaited<ReturnType<HttpVideoProviderModule["pollStatus"]>>;
        try {
          polled = await this.pollStatus(provider, envMeta.jobId, env, input.outputPath, {
            timeoutMs: pollTimeoutMs,
            signal: input.signal,
            mode: input.mode,
            hasFirstFrame,
            hasLastFrame,
            createDownloadSignal,
          });
        } catch (err) {
          input.signal?.throwIfAborted();
          if (!(err instanceof VideoGenExecutionError) || !err.details.retryableOnPoll) throw err;
          if (Date.now() >= deadline) break;
          retryAfterMs = (err.details.retryAfterSec ?? 0) * 1000;
          pollAttempt++;
          continue;
        }

        if (polled.serverIgnoredFirstFrame) sawIgnoredFirstFrame = true;
        if (polled.status === "succeeded") {
          const warnings = [
            ...new Set([
              ...submitWarnings,
              ...(polled.warnings ?? []),
              ...(sawIgnoredFirstFrame ? [firstFrameWarning] : []),
            ]),
          ];
          return {
            ...polled,
            model: polled.model ?? model,
            ...(sawIgnoredFirstFrame ? { serverIgnoredFirstFrame: true } : {}),
            ...(warnings.length ? { warnings } : {}),
          };
        }
        if (polled.status === "failed") {
          throw new VideoGenExecutionError(
            `HTTP video provider '${provider.id}' job '${envMeta.jobId}' failed: ${polled.logs ?? "remote failure"}`,
            {
              providerId: provider.id,
              jobId: envMeta.jobId,
              providerStatus: "failed",
              errorCode: "PROVIDER_ERROR",
              retryable: false,
            },
          );
        }
        const observedAt = Date.now();
        const progressed =
          typeof polled.progress === "number" && polled.progress > (lastProgress ?? -1);
        if (progressed) lastProgress = polled.progress;
        const enteredRunning = polled.status === "running" && queuedStallStartMs !== undefined;
        if (polled.status === "running") {
          queuedStallStartMs = undefined;
          queuedTotalStartMs = undefined;
          renderStartMs ??= observedAt;
          const runningProgressAdvanced =
            typeof polled.progress === "number" &&
            (lastRunningProgress === undefined || polled.progress > lastRunningProgress);
          const runningQueueElapsedAdvanced =
            typeof polled.queueElapsedSec === "number" &&
            lastRunningQueueElapsed !== undefined &&
            polled.queueElapsedSec > lastRunningQueueElapsed;
          if (typeof polled.queueElapsedSec === "number") {
            lastRunningQueueElapsed = polled.queueElapsedSec;
          }
          if (typeof polled.progress === "number") {
            lastRunningProgress = polled.progress;
            if (
              runningStallStartMs === undefined ||
              runningProgressAdvanced ||
              runningQueueElapsedAdvanced
            ) {
              runningStallStartMs = observedAt;
            }
            if (observedAt - runningStallStartMs >= runningStallTimeoutMs) break;
          } else {
            runningStallStartMs = undefined;
          }
        } else if (polled.status === "queued") {
          queuedTotalStartMs ??= observedAt;
          queuedStallStartMs = progressed ? observedAt : (queuedStallStartMs ?? observedAt);
          runningStallStartMs = undefined;
        }
        retryAfterMs = polled.retryAfterMs;
        pollAttempt = progressed || enteredRunning ? 0 : pollAttempt + 1;
      }

      if (queuedStallStartMs !== undefined) {
        const now = Date.now();
        const stalledSec = Math.round((now - queuedStallStartMs) / 1000);
        const totalQueuedSec = Math.round(
          (now - (queuedTotalStartMs ?? queuedStallStartMs)) / 1000,
        );
        throw new VideoGenExecutionError(
          `[UPSTREAM_QUEUE_STALLED] HTTP video provider '${provider.id}' job '${envMeta.jobId}' remained queued with no progress for ${stalledSec}s (${totalQueuedSec}s queued).`,
          {
            providerId: provider.id,
            jobId: envMeta.jobId,
            errorCode: "TIMEOUT",
            providerStatus: "queued",
            needsReconcile: true,
            retryable: false,
            retryableOnPoll: false,
          },
        );
      }

      const runningStalledMs =
        runningStallStartMs === undefined ? 0 : Date.now() - runningStallStartMs;
      if (runningStalledMs >= runningStallTimeoutMs) {
        const stalledSec = Math.round(runningStalledMs / 1000);
        throw new VideoGenExecutionError(
          `[UPSTREAM_RUNNING_STALLED] HTTP video provider '${provider.id}' job '${envMeta.jobId}' remained running at progress=${lastRunningProgress ?? "n/a"}% (queueElapsedSec=${lastRunningQueueElapsed ?? "n/a"}) with no advancement for ${stalledSec}s.`,
          {
            providerId: provider.id,
            jobId: envMeta.jobId,
            errorCode: "TIMEOUT",
            providerStatus: "running",
            needsReconcile: true,
            retryable: false,
            retryableOnPoll: false,
          },
        );
      }

      throw new VideoGenExecutionError(
        `[TIMEOUT] HTTP video provider '${provider.id}' job '${envMeta.jobId}' still running after ${Math.round(renderTimeoutMs / 1000)}s.`,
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
      const res = await sharedFetch(cancelUrl, {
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
