import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../../../platform/config/envCheck.js";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type { VideoGenMode, VideoResolution } from "../../../../platform/contracts/index.js";
import { buildSafeSpawnInvocation } from "../../../../platform/core/processUtils.js";
import {
  type CompanionMcpEndpoint,
  callCompanionMcpTool,
} from "../../../../platform/mcp/companionClient.js";
import type {
  ComputeSession,
  UnifiedResourceRegistryFile,
} from "../../../../platform/resources/contracts.js";
import type { VideoProviderPlugin } from "../shared/contracts/index.js";
import { expandMcpArgsTemplate } from "../shared/mcpTemplateUtils.js";
import { createComfyUiHttpVideoProviderModule } from "./comfyuiHttpVideo.js";
import { createGoogleFlowVideoProviderModule } from "./googleFlowVideo.js";
import { createHttpApiVideoProviderModule } from "./httpVideoProvider.js";

export interface VideoGenProbeResult {
  available: boolean;
  status: "ready" | "optional_unconfigured" | "disabled" | "unavailable";
  detail: string;
  resolvedCommand?: string;
}

export interface VideoGenJobInput {
  prompt: string;
  negativePrompt?: string;
  mode: VideoGenMode;
  durationSec?: number;
  aspectRatio?: string;
  seed?: number;
  referencePaths?: Array<{ role: string; path: string }>;
  referenceUrls?: Array<{ role: string; url: string }>;
  namedInputs?: Record<string, string>;
  elements?: Array<{ id: string; bindName?: string; type?: string }>;
  motionId?: string;
  motionDirection?: string;
  keepOriginalSound?: boolean;
  enableAudio?: boolean;
  hdr?: "none" | "hdr";
  imageCount?: number;
  allowEmptyPrompt?: boolean;
  model?: string;
  generateAudio?: boolean;
  draftOnly?: boolean;
  resolution?: VideoResolution;
  stage?: "draft" | "final";
  poll?: boolean;
  pollTimeoutSec?: number;
  noWatermark?: boolean;
  taskTraceId?: string;
  rationale?: string;
  sourceWorkRef?: string;
  workflowId?: string;
  workflow?: Record<string, unknown>;
  repoRoot?: string;
  unified?: UnifiedResourceRegistryFile;
  computeSession?: ComputeSession;
  outputPath: string;
  signal?: AbortSignal;
  /** Invoked immediately after remote submission returns a provider job ID, before polling begins. */
  onSubmitted?: (info: { providerJobId: string; workRef?: string }) => void;
}

export type VideoProviderErrorCode =
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "MEMBERSHIP_REQUIRED"
  | "VALIDATION_ERROR"
  | "CONTENT_FILTERED"
  | "AUTH_ERROR"
  | "TIMEOUT"
  | "TRANSIENT"
  | "UNKNOWN_SUBMIT_STATE"
  | "PROVIDER_ERROR";

export interface ClassifiedVideoProviderFailure {
  code: VideoProviderErrorCode;
  retryable: boolean;
  retryableOnSubmit: boolean;
  retryableOnPoll: boolean;
  needsReconcile?: boolean;
  retryAfterSec?: number;
  resetHint?: string;
  summary: string;
  fallbackHint: string;
}

const VIDEO_QUOTA_RE =
  /task\.pointnotenough|quota[ _-]?(?:exhausted|exceeded)|resource_exhausted|insufficient[ _-]?(?:quota|credits|balance)|daily limit|usage limit|余额不足|灵感值不足/i;
const VIDEO_MEMBERSHIP_RE =
  /auth\.membershipneed|not available for the current account tier|membership[ _-]?(?:required|need)|需(?:要|有效)?会员/i;
const VIDEO_VALIDATION_RE =
  /invalid[ _-]?(?:argument|parameter|model|input)|missing required|not in allowed|combineditemcap|unsupported (?:option|flag|resolution|duration)/i;
const VIDEO_RATE_LIMIT_RE =
  /\b(?:http\s*429|status\s*429|429\s+too\s+many\s+requests|too many requests|rate[ _-]?limit(?:ed|exceeded)?)\b|频控|限流|请求过于频繁/i;
const VIDEO_AUTH_RE =
  /\b(?:http\s*40[13]|status\s*40[13]|unauthorized|forbidden|not logged in|invalid[ _-]?token|auth(?:entication)?[ _-]?failed)\b|未登录|鉴权失败/i;
const VIDEO_CONTENT_FILTER_RE =
  /safety|content[ _-]?filter|policy violation|prohibited content|nsfw|敏感内容|审核未通过/i;
const VIDEO_TIMEOUT_RE = /\b(?:etimedout|timed?\s*out|abort(?:ed)?|deadline exceeded)\b|超时/i;
const VIDEO_TRANSIENT_RE =
  /\b(?:http\s*50[234]|status\s*50[234]|econnreset|econnrefused|service unavailable|bad gateway)\b/i;

function parseRetrySeconds(text: string): number | undefined {
  const match =
    /\b(?:retry[ _-]?after|retry in|try again in)[\s:=]+(\d+(?:\.\d+)?)\s*(s|sec|seconds|m|min|minutes)?/i.exec(
      text,
    );
  if (!match?.[1]) return undefined;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val < 0) return undefined;
  const unit = match[2]?.toLowerCase() ?? "s";
  return Math.ceil(unit.startsWith("m") ? val * 60 : val);
}

export function classifyVideoProviderFailure(input: {
  stdout?: string;
  stderr?: string;
  errorMessage?: string;
  timedOut?: boolean;
  operationKind?: "submit" | "poll" | "read";
}): ClassifiedVideoProviderFailure {
  const opKind = input.operationKind ?? "submit";
  const text = [input.stderr, input.errorMessage, input.stdout].filter(Boolean).join("\n");
  const retryAfterSec = parseRetrySeconds(text);
  const resetMatch = /\bresets?\s+in\s+([^\r\n.,;]{1,48})/i.exec(text);
  const fallbackHint =
    "Use an already-enabled video provider or switch explicitly to pure procedural code_motion. Never auto-enable disabled providers (enabled: false) without explicit user approval.";
  if (/upstream_queue_stalled|queue\s+stalled|stuck\s+in\s+queued/i.test(text)) {
    return {
      code: "TIMEOUT",
      retryable: false,
      retryableOnSubmit: false,
      retryableOnPoll: false,
      needsReconcile: true,
      summary: "Upstream video provider queue stalled (job remained queued with no progress).",
      fallbackHint:
        "Check diffusion_status(poll=true) to reconcile the existing job before resubmitting.",
    };
  }
  if (input.timedOut || VIDEO_TIMEOUT_RE.test(text)) {
    const retryable = opKind !== "submit";
    return {
      code: "TIMEOUT",
      retryable,
      retryableOnSubmit: false,
      retryableOnPoll: true,
      needsReconcile: opKind === "submit",
      retryAfterSec: retryAfterSec ?? 2,
      summary:
        opKind === "submit"
          ? "Video provider submit timed out; do NOT resubmit until confirming whether a remote task/charge was created."
          : "Video provider request timed out.",
      fallbackHint:
        opKind === "submit"
          ? "Check diffusion_list / diffusion_status(poll=true) before retrying to avoid duplicate paid generation."
          : fallbackHint,
    };
  }
  if (VIDEO_MEMBERSHIP_RE.test(text)) {
    return {
      code: "MEMBERSHIP_REQUIRED",
      retryable: false,
      retryableOnSubmit: false,
      retryableOnPoll: false,
      summary: "Requested model or specification requires a higher account membership tier.",
      fallbackHint:
        "Do NOT silently downgrade or switch models. Offer the user either (1) upgrading membership in their matching region, or (2) confirming an available model/resolution from who_am_i.",
    };
  }
  if (VIDEO_QUOTA_RE.test(text)) {
    return {
      code: "QUOTA_EXHAUSTED",
      retryable: false,
      retryableOnSubmit: false,
      retryableOnPoll: false,
      retryAfterSec,
      resetHint: resetMatch?.[1]?.trim(),
      summary: "Video provider quota or credits exhausted.",
      fallbackHint:
        "Inspect account balance (e.g. 'kling-plugin account') and verify no task was created before retrying. " +
        fallbackHint,
    };
  }
  if (VIDEO_RATE_LIMIT_RE.test(text)) {
    return {
      code: "RATE_LIMITED",
      retryable: true,
      retryableOnSubmit: true,
      retryableOnPoll: true,
      retryAfterSec: retryAfterSec ?? 5,
      summary: "Video provider rate-limited the request (HTTP 429).",
      fallbackHint,
    };
  }
  if (VIDEO_AUTH_RE.test(text)) {
    return {
      code: "AUTH_ERROR",
      retryable: false,
      retryableOnSubmit: false,
      retryableOnPoll: false,
      summary: "Video provider authentication failed or session is not logged in.",
      fallbackHint:
        "Run the provider's official login command (e.g. 'kling-plugin login') and verify via who_am_i. Never read ~/.kling/.credentials.",
    };
  }
  if (VIDEO_VALIDATION_RE.test(text)) {
    return {
      code: "VALIDATION_ERROR",
      retryable: false,
      retryableOnSubmit: false,
      retryableOnPoll: false,
      summary: "Video provider rejected invalid or missing model parameters.",
      fallbackHint:
        "Run provider_capabilities / who_am_i to inspect required arguments and allowed values; ask user before modifying requested parameters.",
    };
  }
  if (VIDEO_CONTENT_FILTER_RE.test(text)) {
    return {
      code: "CONTENT_FILTERED",
      retryable: false,
      retryableOnSubmit: false,
      retryableOnPoll: false,
      summary: "Video provider rejected the prompt or reference due to content filtering.",
      fallbackHint:
        "Revise the prompt/reference imagery to satisfy provider safety rules before retrying.",
    };
  }
  if (VIDEO_TRANSIENT_RE.test(text)) {
    const retryable = opKind !== "submit";
    return {
      code: "TRANSIENT",
      retryable,
      retryableOnSubmit: false,
      retryableOnPoll: true,
      needsReconcile: opKind === "submit",
      retryAfterSec: retryAfterSec ?? 2,
      summary:
        opKind === "submit"
          ? "Transient gateway/network failure during paid submit; verify remote task state before retrying."
          : "Transient video provider gateway or network error.",
      fallbackHint:
        opKind === "submit"
          ? "Do NOT auto-resubmit a paid generation after 502/503/504/ECONNRESET; reconcile via diffusion_status(poll=true) first."
          : fallbackHint,
    };
  }
  return {
    code: "PROVIDER_ERROR",
    retryable: false,
    retryableOnSubmit: false,
    retryableOnPoll: false,
    summary: input.errorMessage?.trim().slice(0, 240) || "Video provider execution failed.",
    fallbackHint,
  };
}

export class VideoGenExecutionError extends Error {
  constructor(
    message: string,
    readonly details: {
      providerId?: string;
      jobId?: string;
      workRef?: string;
      providerStatus?: "queued" | "running" | "failed";
      errorCode?: VideoProviderErrorCode;
      retryable?: boolean;
      retryableOnSubmit?: boolean;
      retryableOnPoll?: boolean;
      needsReconcile?: boolean;
      retryAfterSec?: number;
      resetHint?: string;
      fallbackHint?: string;
      stdout?: string;
      stderr?: string;
    } = {},
  ) {
    super(message);
    this.name = "VideoGenExecutionError";
  }
}

export interface KlingModelSpec {
  model: string;
  alias?: string;
  description?: string;
  arguments?: Array<Record<string, unknown>>;
  inputs?: Array<Record<string, unknown>>;
  combinedItemCap?: Record<string, unknown>;
  mediaConstraints?: Record<string, unknown>;
}

export interface KlingWhoAmIResult {
  ok: boolean;
  providerId: string;
  resolvedCommand?: string;
  region?: string;
  account?: string;
  userId?: string;
  authMode?: string;
  membershipType?: string;
  models?: string[];
  defaultModels?: Record<string, string>;
  modelSpecs?: Record<string, KlingModelSpec[]>;
  credits?: number;
  rawSummary?: Record<string, unknown>;
  error?: string;
  errorCode?: VideoProviderErrorCode;
}

export type VideoProviderAssetKind = "elements" | "motions" | "voices" | "workflows";

export interface VideoProviderCancelResult {
  supported: boolean;
  cancelled: boolean;
  detail: string;
}

export interface VideoProviderAssetsResult {
  ok: boolean;
  providerId: string;
  kind: VideoProviderAssetKind;
  items: Array<Record<string, unknown>>;
  rawSummary?: Record<string, unknown>;
  error?: string;
  errorCode?: VideoProviderErrorCode;
}

const SECRET_WHOAMI_KEY_RE =
  /(?:api[_-]?key|token|secret|password|credential|authorization|cookie|signature)/i;

function sanitizeWhoAmI(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeWhoAmI);
  if (value && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_WHOAMI_KEY_RE.test(key)) continue;
      clean[key] = sanitizeWhoAmI(item);
    }
    return clean;
  }
  return value;
}

export interface DefaultVideoGenRegistryOptions {
  callMcpTool?: typeof callCompanionMcpTool;
}

export interface VideoGenJobResult {
  status: "queued" | "running" | "succeeded" | "failed" | "delegate_to_brain";
  providerId: string;
  jobId?: string;
  model?: string;
  outputPath?: string;
  videoUrl?: string;
  urlWithoutWatermark?: string;
  previewUrl?: string;
  previewUrlWithoutWatermark?: string;
  coverUrl?: string;
  creditsConsumed?: number;
  sampleInfo?: Record<string, unknown>;
  canUpscaleFinal?: boolean;
  workRef?: string;
  seed?: number;
  timedOut?: boolean;
  needsReconcile?: boolean;
  warnings?: string[];
  serverIgnoredFirstFrame?: boolean;
  queueElapsedSec?: number;
  actualWidth?: number;
  actualHeight?: number;
  resolutionDowngraded?: boolean;
  logs?: string;
}

export interface VideoGenProviderModule {
  readonly id: string;
  readonly kind: VideoProviderPlugin["kind"];
  probe(provider: VideoProviderPlugin, env?: NodeJS.ProcessEnv): VideoGenProbeResult;
  generate(
    provider: VideoProviderPlugin,
    input: VideoGenJobInput,
    env?: NodeJS.ProcessEnv,
  ): Promise<VideoGenJobResult>;
  discoverCapabilities?(
    provider: VideoProviderPlugin,
    env?: NodeJS.ProcessEnv,
    options?: {
      includeAccount?: boolean;
      tools?: string[];
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<KlingWhoAmIResult>;
  pollStatus?(
    provider: VideoProviderPlugin,
    jobId: string,
    env?: NodeJS.ProcessEnv,
    outputPath?: string,
    options?: {
      noWatermark?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
      mode?: VideoGenMode;
      hasFirstFrame?: boolean;
      submittedAtMs?: number;
      requestedResolution?: VideoResolution;
    },
  ): Promise<VideoGenJobResult>;
  pollBatchStatus?(
    provider: VideoProviderPlugin,
    jobIds: string[],
    env?: NodeJS.ProcessEnv,
    options?: {
      outputDir?: string;
      noWatermark?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<VideoGenJobResult[]>;
  cancelRemote?(
    provider: VideoProviderPlugin,
    jobId: string,
    env?: NodeJS.ProcessEnv,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<VideoProviderCancelResult>;
  listProviderAssets?(
    provider: VideoProviderPlugin,
    kind: VideoProviderAssetKind,
    env?: NodeJS.ProcessEnv,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<VideoProviderAssetsResult>;
}

function assertProviderEnabled(provider: VideoProviderPlugin): void {
  if (!provider.enabled || isToolDisabled(provider.id)) {
    throw new ResourceDisabledError("videoProviders", provider.id);
  }
}

/**
 * Resolves `kling-plugin` from PATH or the official installer wrapper location (`~/.kling/bin`).
 * Never reads `~/.kling/.credentials` or any OAuth token files.
 */
export function resolveKlingPluginCommand(
  command = "kling-plugin",
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = command.trim() || "kling-plugin";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  const useScopedPath = env !== process.env || env.PATH !== undefined || env.Path !== undefined;
  let fromPath: string | undefined;
  if (useScopedPath && env !== process.env) {
    const rawPath = env.PATH ?? env.Path ?? "";
    const dirs = rawPath
      .split(path.delimiter)
      .map((dir) => dir.trim())
      .filter(Boolean);
    const exts =
      process.platform === "win32"
        ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
            .split(";")
            .map((ext) => ext.trim())
            .filter(Boolean)
        : [""];
    outer: for (const dir of dirs) {
      for (const ext of exts) {
        const candidate =
          process.platform === "win32" && !path.extname(configured)
            ? path.join(dir, `${configured}${ext}`)
            : path.join(dir, configured);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          fromPath = candidate;
          break outer;
        }
      }
    }
  } else {
    fromPath = resolveCommandOnPath(configured);
  }
  if (fromPath) return fromPath;
  if (configured !== "kling-plugin") return undefined;
  const home = env.USERPROFILE?.trim() || env.HOME?.trim();
  if (!home) return undefined;
  const candidates =
    process.platform === "win32"
      ? [
          path.join(home, ".kling", "bin", "kling-plugin.cmd"),
          path.join(home, ".kling", "bin", "kling-plugin"),
        ]
      : [path.join(home, ".kling", "bin", "kling-plugin")];
  return candidates.find((candidate) =>
    fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(),
  );
}

export function expandMcpVideoArgs(
  provider: VideoProviderPlugin,
  input: VideoGenJobInput,
): Record<string, unknown> {
  const firstFramePath = input.referencePaths?.find((entry) => {
    const role = entry.role.trim().toLowerCase();
    return role === "first_frame" || role === "subject_image";
  })?.path;
  const lastFramePath = input.referencePaths?.find(
    (entry) => entry.role.trim().toLowerCase() === "last_frame",
  )?.path;
  const referenceVideoPath = input.referencePaths?.find((entry) => {
    const role = entry.role.trim().toLowerCase();
    return role === "pacing_video" || role === "motion_video" || role === "video";
  })?.path;
  const audioRefPath = input.referencePaths?.find((entry) => {
    const role = entry.role.trim().toLowerCase();
    return role === "audio_ref" || role === "audio";
  })?.path;
  const variables: Record<string, unknown> = {
    prompt: input.prompt,
    negativePrompt: provider.negativeCharLimit === 0 ? undefined : input.negativePrompt,
    mode: input.mode,
    durationSec: input.durationSec,
    aspectRatio: input.aspectRatio,
    resolution:
      input.resolution ??
      (input.draftOnly ? (provider.defaultDraftResolution ?? "480p") : undefined),
    stage: input.stage ?? (input.draftOnly ? "draft" : "final"),
    draftOnly: input.draftOnly,
    sourceWorkRef: input.sourceWorkRef,
    seed: input.seed,
    model: input.model ?? provider.defaultModel,
    generateAudio: input.generateAudio ?? input.enableAudio,
    workflowId: input.workflowId,
    outputPath: input.outputPath,
    referencePaths: input.referencePaths ?? [],
    referenceUrls: input.referenceUrls ?? [],
    firstFramePath,
    lastFramePath,
    referenceVideoPath,
    audioRefPath,
  };
  const template = provider.mcpArgsTemplate ?? {
    prompt: "{{prompt}}",
    mode: "{{mode}}",
    outputPath: "{{outputPath}}",
  };
  return expandMcpArgsTemplate(template, variables);
}

function parseMcpPathCandidate(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:output(?: path)?|video(?: path)?|saved to|file):\s+/i, "")
    .replace(/^["']|["']$/g, "");
}

function* collectMcpVideoPaths(value: unknown, depth = 0): Generator<string> {
  if (typeof value === "string") {
    const cleaned = parseMcpPathCandidate(value);
    if (cleaned) yield cleaned;
    return;
  }
  if (!value || typeof value !== "object" || depth >= 5) return;
  if (Array.isArray(value)) {
    for (const item of value) yield* collectMcpVideoPaths(item, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of [
    "outputPath",
    "output_path",
    "videoPath",
    "video_path",
    "path",
    "file",
    "videos",
    "outputs",
    "files",
    "data",
    "result",
  ]) {
    if (Object.hasOwn(record, key)) {
      yield* collectMcpVideoPaths(record[key], depth + 1);
    }
  }
}

function* collectMcpTextPaths(text: string): Generator<string> {
  const trimmed = text.trim();
  if (!trimmed) return;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    yield* collectMcpVideoPaths(parsed);
    return;
  } catch {
    // Not a JSON object; scan individual lines.
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const cleaned = parseMcpPathCandidate(line);
    if (cleaned) yield cleaned;
  }
}

function isNonEmptyLocalFile(candidate: string): boolean {
  if (!candidate || candidate.includes("\0") || /^[\\/]{2}/.test(candidate)) return false;
  const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && !stat.isSymbolicLink() && stat.size > 0);
}

function hasValidVideoContainer(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".mp4" && ext !== ".mov" && ext !== ".m4v" && ext !== ".webm" && ext !== ".mkv") {
    return true;
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 8) return false;
    if (ext === ".webm" || ext === ".mkv") {
      return header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
    }
    // ISO BMFF / MP4 / MOV: box type at bytes 4..8 is typically "ftyp" (or moov/mdat/free/wide).
    const boxType = header.subarray(4, 8).toString("ascii");
    return (
      boxType === "ftyp" ||
      boxType === "moov" ||
      boxType === "mdat" ||
      boxType === "wide" ||
      boxType === "free"
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function extractMcpVideoMetadata(
  structuredContent: unknown,
  text: string,
): Pick<
  VideoGenJobResult,
  "jobId" | "workRef" | "sampleInfo" | "videoUrl" | "canUpscaleFinal" | "seed"
> {
  let obj: Record<string, unknown> | undefined = asRecord(structuredContent);
  if (!obj && text.trim()) {
    try {
      obj = asRecord(JSON.parse(text.trim()));
    } catch {
      obj = undefined;
    }
  }
  const nested = asRecord(obj?.body) ?? asRecord(obj?.data) ?? asRecord(obj?.result) ?? obj;
  const works = Array.isArray(nested?.works) ? nested.works : [];
  const firstWork = asRecord(works[0]);
  const pickStr = (...vals: unknown[]): string | undefined =>
    vals.find((v): v is string => typeof v === "string" && v.trim().length > 0);
  const rawSeed = nested?.seed ?? obj?.seed;
  const seed = typeof rawSeed === "number" && Number.isInteger(rawSeed) ? rawSeed : undefined;
  const sampleInfo = asRecord(firstWork?.sampleInfo) ?? asRecord(nested?.sampleInfo);
  const canUpscaleFinal =
    typeof firstWork?.canUpscaleFinal === "boolean"
      ? firstWork.canUpscaleFinal
      : typeof nested?.canUpscaleFinal === "boolean"
        ? nested.canUpscaleFinal
        : undefined;
  return {
    jobId: pickStr(
      nested?.jobId,
      nested?.job_id,
      nested?.generationId,
      nested?.generation_id,
      nested?.prompt_id,
      obj?.jobId,
      obj?.prompt_id,
    ),
    workRef: pickStr(firstWork?.workRef, nested?.workRef, obj?.workRef),
    videoUrl: pickStr(firstWork?.url, nested?.videoUrl, nested?.video_url, obj?.videoUrl),
    sampleInfo: seed !== undefined ? { ...(sampleInfo ?? {}), seed } : sampleInfo,
    canUpscaleFinal,
    seed,
  };
}

export function extractJsonEnvelope(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    // CLI may emit progress lines before or after the JSON envelope.
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith("{")) continue;
    try {
      const parsed = asRecord(JSON.parse(line));
      if (parsed) return parsed;
    } catch {
      // Keep scanning earlier lines.
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return asRecord(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function appendKlingCommonFlags(args: string[], input: VideoGenJobInput): void {
  if (input.poll === false && input.outputPath) {
    throw new Error(
      "kling-plugin forbids combining '--poll 0' with '--output'. Omit '--output' when disabling inline polling, or enable polling to download automatically.",
    );
  }
  if (input.noWatermark) args.push("--no-watermark");
  if (input.taskTraceId?.trim()) args.push("--task-trace-id", input.taskTraceId.trim());
  if (input.rationale?.trim()) args.push("--rationale", input.rationale.trim());
  if (input.outputPath) args.push("--output", input.outputPath);
  if (input.poll === false) {
    args.push("--poll", "0");
  } else if (input.pollTimeoutSec !== undefined && input.pollTimeoutSec > 0) {
    args.push("--poll", String(Math.round(input.pollTimeoutSec)));
  } else {
    args.push("--poll");
  }
  args.push("-q");
}

function parseKlingAvailableModels(raw: unknown): {
  models?: string[];
  defaultModels?: Record<string, string>;
  modelSpecs?: Record<string, KlingModelSpec[]>;
} {
  if (Array.isArray(raw)) {
    const models = raw
      .map((item) => {
        if (typeof item === "string") return item;
        const rec = asRecord(item);
        return typeof rec?.model === "string"
          ? rec.model
          : typeof rec?.id === "string"
            ? rec.id
            : typeof rec?.name === "string"
              ? rec.name
              : undefined;
      })
      .filter((entry): entry is string => Boolean(entry));
    return { models: models.length ? [...new Set(models)] : undefined };
  }
  const map = asRecord(raw);
  if (!map) return {};
  const modelSet = new Set<string>();
  const defaultModels: Record<string, string> = {};
  const modelSpecs: Record<string, KlingModelSpec[]> = {};
  for (const [toolName, entry] of Object.entries(map)) {
    const entryObj = asRecord(entry);
    const list = Array.isArray(entry)
      ? entry
      : Array.isArray(entryObj?.models)
        ? entryObj.models
        : [];
    if (typeof entryObj?.defaultModel === "string" && entryObj.defaultModel.trim()) {
      defaultModels[toolName] = entryObj.defaultModel.trim();
    }
    const specs: KlingModelSpec[] = [];
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        modelSet.add(item.trim());
        specs.push({ model: item.trim() });
        continue;
      }
      const rec = asRecord(item);
      const modelId =
        typeof rec?.model === "string"
          ? rec.model.trim()
          : typeof rec?.id === "string"
            ? rec.id.trim()
            : typeof rec?.name === "string"
              ? rec.name.trim()
              : undefined;
      if (!modelId) continue;
      modelSet.add(modelId);
      specs.push({
        model: modelId,
        ...(typeof rec?.alias === "string" ? { alias: rec.alias } : {}),
        ...(typeof rec?.description === "string" ? { description: rec.description } : {}),
        ...(Array.isArray(rec?.arguments)
          ? { arguments: rec.arguments as Array<Record<string, unknown>> }
          : {}),
        ...(Array.isArray(rec?.inputs)
          ? { inputs: rec.inputs as Array<Record<string, unknown>> }
          : {}),
        ...(asRecord(rec?.combinedItemCap)
          ? { combinedItemCap: asRecord(rec?.combinedItemCap) }
          : {}),
        ...(asRecord(rec?.mediaConstraints)
          ? { mediaConstraints: asRecord(rec?.mediaConstraints) }
          : {}),
      });
    }
    if (specs.length) modelSpecs[toolName] = specs;
  }
  return {
    ...(modelSet.size ? { models: [...modelSet] } : {}),
    ...(Object.keys(defaultModels).length ? { defaultModels } : {}),
    ...(Object.keys(modelSpecs).length ? { modelSpecs } : {}),
  };
}

export function buildKlingCliArgs(
  input: VideoGenJobInput,
  provider?: Pick<VideoProviderPlugin, "id"> &
    Partial<
      Pick<
        VideoProviderPlugin,
        | "defaultModel"
        | "negativeCharLimit"
        | "defaultDraftResolution"
        | "defaultFinalResolution"
        | "supportsDraftToFinal"
        | "supportsMotionControl"
        | "supportsElements"
      >
    >,
): string[] {
  const model = input.model?.trim() || provider?.defaultModel?.trim();
  if (!model) {
    throw new Error(
      `kling-plugin requires an explicit '--model <name>' argument for '${provider?.id ?? "kling-cli"}'. Run 'kling-plugin who_am_i' to inspect available models and pass model or configure defaultModel.`,
    );
  }
  if (input.poll === false && input.outputPath) {
    throw new Error(
      "kling-plugin forbids combining '--poll 0' with '--output'. Omit '--output' when disabling inline polling, or enable polling to download automatically.",
    );
  }
  const args: string[] = [];
  if (input.sourceWorkRef?.trim()) {
    if (provider?.supportsDraftToFinal === false) {
      throw new Error(
        `Video provider '${provider.id}' does not support draft_to_final_video promotion.`,
      );
    }
    // draft_to_final_video restores prompt & refs server-side; never attach prompt/refs/duration.
    args.push(
      "draft_to_final_video",
      "--model",
      model,
      "--source_work",
      input.sourceWorkRef.trim(),
    );
    appendKlingCommonFlags(args, input);
    return args;
  }

  const hasMotionControl = Boolean(input.motionId?.trim() || input.motionDirection?.trim());
  const subcommand = hasMotionControl
    ? "motion_control"
    : input.mode === "t2v"
      ? "text_to_video"
      : input.mode === "full_ref"
        ? "omni_ref_video"
        : "image_to_video";

  if (subcommand === "motion_control" && provider?.supportsMotionControl === false) {
    throw new Error(`Video provider '${provider.id}' does not support motion_control.`);
  }
  args.push(subcommand, "--model", model);

  if (subcommand === "motion_control") {
    if (input.motionId?.trim()) args.push("--motionId", input.motionId.trim());
    if (input.motionDirection?.trim()) args.push("--motionDirection", input.motionDirection.trim());
  } else {
    const effectiveResolution =
      input.resolution ??
      (input.draftOnly ? (provider?.defaultDraftResolution ?? "480p") : undefined);
    if (effectiveResolution) {
      args.push("--resolution", effectiveResolution);
    }
    if (input.durationSec !== undefined) {
      args.push("--duration", String(Math.round(input.durationSec)));
    }
    if (input.aspectRatio?.trim()) args.push("--aspectRatio", input.aspectRatio.trim());
    if (input.hdr) args.push("--hdr", input.hdr);
    if (input.imageCount !== undefined && input.imageCount > 0) {
      args.push("--imageCount", String(Math.round(input.imageCount)));
    }
    if (input.keepOriginalSound !== undefined) {
      args.push("--keepOriginalSound", input.keepOriginalSound ? "true" : "false");
    }
    if (input.enableAudio !== undefined) {
      args.push("--enableAudio", input.enableAudio ? "true" : "false");
    } else if (input.generateAudio !== undefined) {
      args.push("--enableAudio", input.generateAudio ? "true" : "false");
    }
    if (input.negativePrompt?.trim() && provider?.negativeCharLimit !== 0) {
      args.push("--negative_prompt", input.negativePrompt.trim());
    }
    if (input.seed !== undefined) {
      args.push("--seed", String(input.seed));
    }
  }

  if (input.elements?.length) {
    if (provider?.supportsElements === false) {
      throw new Error(`Video provider '${provider.id}' does not support Elements binding.`);
    }
    args.push("--elements", JSON.stringify(input.elements));
  }

  const hasNamedInputs = Boolean(input.namedInputs && Object.keys(input.namedInputs).length > 0);
  if (hasNamedInputs) {
    for (const [slot, target] of Object.entries(input.namedInputs!)) {
      if (slot.trim() && target.trim()) {
        args.push("--input", `${slot.trim()}=${target.trim()}`);
      }
    }
  } else {
    const pushRef = (roleRaw: string, value: string) => {
      const role = roleRaw.trim().toLowerCase();
      if (
        role === "reference-sheet" ||
        role === "reference_sheet" ||
        role === "contact_sheet" ||
        role === "contact-sheet"
      ) {
        throw new Error(
          `kling-plugin cannot accept a multi-tile '${roleRaw}' contact sheet as '--image'. Pass isolated single-frame references (e.g. 'first_frame' or 'last_frame') instead.`,
        );
      }
      if (role === "draft_clip" || role === "draft-clip") {
        throw new Error(
          `kling-plugin cannot accept '${roleRaw}' MP4 artifact as '--image'. Pass sourceWorkRef for draft_to_final_video promotion instead.`,
        );
      }
      if (role === "first_frame" || role === "subject_image") args.push("--image", value);
      else if (role === "last_frame") args.push("--tailImage", value);
      else if (role === "pacing_video" || role === "motion_video" || role === "video") {
        args.push("--video", value);
      } else if (role === "audio_ref" || role === "audio") args.push("--audio", value);
      else if (role === "voice" || role === "voice_id") args.push("--voice", value);
      else args.push("--image", value);
    };
    for (const ref of input.referencePaths ?? []) pushRef(ref.role, ref.path);
    // Public URLs (CDN / prior works[].url) pass through directly without download or re-upload.
    for (const ref of input.referenceUrls ?? []) pushRef(ref.role, ref.url);
  }

  if (input.prompt.trim().length > 0) {
    args.push(input.prompt);
  } else if (input.allowEmptyPrompt && subcommand === "image_to_video") {
    args.push("--prompt", "");
  }
  appendKlingCommonFlags(args, input);
  return args;
}

export async function queryKlingAccount(
  provider: VideoProviderPlugin,
  env: NodeJS.ProcessEnv = process.env,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{
  ok: boolean;
  userId?: string;
  membershipType?: string;
  credits?: number;
  error?: string;
  errorCode?: VideoProviderErrorCode;
}> {
  const resolvedCommand = resolveKlingPluginCommand(provider.command, env);
  if (!resolvedCommand) {
    return {
      ok: false,
      error: `kling-plugin CLI not found for '${provider.id}'.`,
      errorCode: "PROVIDER_ERROR",
    };
  }
  try {
    const { stdout } = await runCommand(
      resolvedCommand,
      ["account", "-q"],
      options?.timeoutMs ?? 15_000,
      env,
      options?.signal,
    );
    const parsed = extractJsonEnvelope(stdout);
    const clean = parsed ? (sanitizeWhoAmI(parsed) as Record<string, unknown>) : undefined;
    const body = asRecord(clean?.body) ?? clean;
    if (parsed?.ok === false) {
      const classified = classifyVideoProviderFailure({ stdout, operationKind: "read" });
      return { ok: false, error: classified.summary, errorCode: classified.code };
    }
    const rawCredits =
      body?.availableRemainCredits ?? body?.credits ?? body?.balance ?? body?.points;
    return {
      ok: true,
      userId:
        typeof body?.userId === "string" || typeof body?.userId === "number"
          ? String(body.userId)
          : undefined,
      membershipType: typeof body?.membershipType === "string" ? body.membershipType : undefined,
      credits:
        typeof rawCredits === "number" && Number.isFinite(rawCredits) ? rawCredits : undefined,
    };
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string };
    const classified = classifyVideoProviderFailure({
      stdout: err.stdout,
      stderr: err.stderr,
      errorMessage: err.message,
      operationKind: "read",
    });
    return {
      ok: false,
      error: `[${classified.code}] ${err.message.slice(0, 240)}`,
      errorCode: classified.code,
    };
  }
}

export async function queryKlingWhoAmI(
  provider: VideoProviderPlugin,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    includeAccount?: boolean;
    tools?: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<KlingWhoAmIResult> {
  const resolvedCommand = resolveKlingPluginCommand(provider.command, env);
  if (!resolvedCommand) {
    return {
      ok: false,
      providerId: provider.id,
      error: `kling-plugin CLI not found for '${provider.id}'. Install @klingai/plugin-${provider.region ?? "cn"} and run 'kling-plugin login'.`,
      errorCode: "PROVIDER_ERROR",
    };
  }
  try {
    const cmdArgs = ["who_am_i"];
    for (const tool of options?.tools ?? []) {
      if (tool.trim()) cmdArgs.push("--tools", tool.trim());
    }
    cmdArgs.push("-q");
    const { stdout } = await runCommand(
      resolvedCommand,
      cmdArgs,
      options?.timeoutMs ?? 15_000,
      env,
      options?.signal,
    );
    const parsed = extractJsonEnvelope(stdout);
    const clean = parsed ? (sanitizeWhoAmI(parsed) as Record<string, unknown>) : undefined;
    const body = asRecord(clean?.body) ?? clean;
    if (parsed?.ok === false) {
      const classified = classifyVideoProviderFailure({ stdout, operationKind: "read" });
      return {
        ok: false,
        providerId: provider.id,
        resolvedCommand,
        error: classified.summary,
        errorCode: classified.code,
        rawSummary: clean,
      };
    }
    const modelInfo = parseKlingAvailableModels(body?.availableModels ?? body?.models);
    const userObj = asRecord(body?.user);
    const rawUserId = userObj?.userId ?? body?.userId;
    const rawCredits =
      body?.availableRemainCredits ?? body?.credits ?? body?.balance ?? body?.points;
    let credits =
      typeof rawCredits === "number" && Number.isFinite(rawCredits) ? rawCredits : undefined;
    let membershipType = typeof body?.membershipType === "string" ? body.membershipType : undefined;
    let userId =
      typeof rawUserId === "string" || typeof rawUserId === "number"
        ? String(rawUserId)
        : undefined;
    if (options?.includeAccount) {
      const acct = await queryKlingAccount(provider, env, options);
      if (acct.ok) {
        if (credits === undefined && acct.credits !== undefined) credits = acct.credits;
        if (!membershipType && acct.membershipType) membershipType = acct.membershipType;
        if (!userId && acct.userId) userId = acct.userId;
      }
    }
    return {
      ok: true,
      providerId: provider.id,
      resolvedCommand,
      region: typeof body?.region === "string" ? body.region : provider.region,
      account:
        typeof body?.account === "string"
          ? body.account
          : typeof body?.user === "string"
            ? body.user
            : typeof body?.nickname === "string"
              ? body.nickname
              : undefined,
      ...(userId ? { userId } : {}),
      ...(typeof body?.authMode === "string" ? { authMode: body.authMode } : {}),
      ...(membershipType ? { membershipType } : {}),
      ...(modelInfo.models ? { models: modelInfo.models } : {}),
      ...(modelInfo.defaultModels ? { defaultModels: modelInfo.defaultModels } : {}),
      ...(modelInfo.modelSpecs ? { modelSpecs: modelInfo.modelSpecs } : {}),
      ...(credits !== undefined ? { credits } : {}),
      ...(clean ? { rawSummary: clean } : {}),
    };
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string };
    const classified = classifyVideoProviderFailure({
      stdout: err.stdout,
      stderr: err.stderr,
      errorMessage: err.message,
      operationKind: "read",
    });
    return {
      ok: false,
      providerId: provider.id,
      resolvedCommand,
      error: `[${classified.code}] ${err.message.slice(0, 300)}`,
      errorCode: classified.code,
    };
  }
}

export async function listKlingAssets(
  provider: VideoProviderPlugin,
  kind: VideoProviderAssetKind,
  env: NodeJS.ProcessEnv = process.env,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<VideoProviderAssetsResult> {
  const resolvedCommand = resolveKlingPluginCommand(provider.command, env);
  if (!resolvedCommand) {
    return {
      ok: false,
      providerId: provider.id,
      kind,
      items: [],
      error: `kling-plugin CLI not found for '${provider.id}'.`,
      errorCode: "PROVIDER_ERROR",
    };
  }
  const command =
    kind === "elements"
      ? "element_list"
      : kind === "motions"
        ? "motion_library_list"
        : kind === "voices"
          ? "voice_list"
          : "skill_catalog";
  try {
    const { stdout } = await runCommand(
      resolvedCommand,
      [command, "-q"],
      options?.timeoutMs ?? 20_000,
      env,
      options?.signal,
    );
    const parsed = extractJsonEnvelope(stdout);
    const clean = parsed ? (sanitizeWhoAmI(parsed) as Record<string, unknown>) : undefined;
    const body = asRecord(clean?.body) ?? clean;
    if (parsed?.ok === false) {
      const classified = classifyVideoProviderFailure({ stdout, operationKind: "read" });
      return {
        ok: false,
        providerId: provider.id,
        kind,
        items: [],
        error: classified.summary,
        errorCode: classified.code,
        rawSummary: clean,
      };
    }
    const rawItems =
      kind === "elements"
        ? (body?.elements ?? body?.items ?? body?.list)
        : kind === "motions"
          ? (body?.motions ?? body?.items ?? body?.list)
          : kind === "workflows"
            ? (body?.workflows ?? body?.items)
            : [
                ...(Array.isArray(body?.userVoices) ? body.userVoices : []),
                ...(Array.isArray(body?.ttsVoices) ? body.ttsVoices : []),
              ];
    const items = Array.isArray(rawItems)
      ? rawItems.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)))
      : [];
    return { ok: true, providerId: provider.id, kind, items, rawSummary: clean };
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string };
    const classified = classifyVideoProviderFailure({
      stdout: err.stdout,
      stderr: err.stderr,
      errorMessage: err.message,
      operationKind: "read",
    });
    return {
      ok: false,
      providerId: provider.id,
      kind,
      items: [],
      error: `[${classified.code}] ${err.message.slice(0, 240)}`,
      errorCode: classified.code,
    };
  }
}

export async function queryKlingTaskStatus(
  provider: VideoProviderPlugin,
  jobId: string,
  env: NodeJS.ProcessEnv = process.env,
  outputPath?: string,
  options?: { noWatermark?: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<VideoGenJobResult> {
  assertProviderEnabled(provider);
  const binary = resolveKlingPluginCommand(provider.command, env);
  if (!binary) {
    throw new VideoGenExecutionError(
      `kling-plugin CLI not found for '${provider.id}'. Install @klingai/plugin-${provider.region ?? "cn"} and run 'kling-plugin login'.`,
      { providerId: provider.id, jobId, errorCode: "PROVIDER_ERROR", retryable: false },
    );
  }
  const args = ["query_tasks", jobId.trim()];
  if (outputPath) args.push("--output", outputPath);
  if (options?.noWatermark) args.push("--no-watermark");
  args.push("-q");
  const timeoutMs = options?.timeoutMs ?? 60_000;
  try {
    const { stdout } = await runCommand(binary, args, timeoutMs, env, options?.signal);
    return parseKlingCliResponse(provider.id, stdout, outputPath ?? "");
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string };
    const stdout = typeof err.stdout === "string" ? err.stdout : "";
    const stderr = typeof err.stderr === "string" ? err.stderr : "";
    const partial = stdout
      ? parseKlingCliResponse(provider.id, stdout, outputPath ?? "")
      : undefined;
    const classified = classifyVideoProviderFailure({
      stdout,
      stderr,
      errorMessage: err.message,
      operationKind: "poll",
    });
    throw new VideoGenExecutionError(`[${classified.code}] ${err.message}`, {
      providerId: provider.id,
      jobId: partial?.jobId ?? jobId.trim(),
      workRef: partial?.workRef,
      providerStatus: "failed",
      errorCode: classified.code,
      retryable: classified.retryable,
      retryableOnSubmit: classified.retryableOnSubmit,
      retryableOnPoll: classified.retryableOnPoll,
      retryAfterSec: classified.retryAfterSec,
      resetHint: classified.resetHint,
      fallbackHint: classified.fallbackHint,
      stdout: stdout.slice(0, 2000),
      stderr: stderr.slice(0, 1000),
    });
  }
}

export async function queryKlingTasksBatch(
  provider: VideoProviderPlugin,
  jobIds: string[],
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    outputDir?: string;
    noWatermark?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<VideoGenJobResult[]> {
  assertProviderEnabled(provider);
  const cleanIds = [...new Set(jobIds.map((id) => id.trim()).filter(Boolean))];
  if (cleanIds.length === 0) return [];
  const binary = resolveKlingPluginCommand(provider.command, env);
  if (!binary) {
    throw new VideoGenExecutionError(`kling-plugin CLI not found for '${provider.id}'.`, {
      providerId: provider.id,
      errorCode: "PROVIDER_ERROR",
      retryable: false,
    });
  }
  const args = ["query_tasks", ...cleanIds];
  if (options?.outputDir) args.push("--output", options.outputDir);
  if (options?.noWatermark) args.push("--no-watermark");
  args.push("-q");
  const { stdout } = await runCommand(
    binary,
    args,
    options?.timeoutMs ?? 90_000,
    env,
    options?.signal,
  );
  const parsed = extractJsonEnvelope(stdout);
  const body = asRecord(parsed?.body) ?? parsed;
  const generations = Array.isArray(body?.generations) ? body.generations : [];
  if (generations.length > 0) {
    return generations.map((entry) => {
      const rec = asRecord(entry);
      const id =
        typeof rec?.generationId === "string"
          ? rec.generationId
          : typeof rec?.generation_id === "string"
            ? rec.generation_id
            : undefined;
      const inner = asRecord(rec?.result) ?? rec;
      const expectedOut = options?.outputDir && id ? path.join(options.outputDir, `${id}.mp4`) : "";
      return parseKlingCliResponse(
        provider.id,
        JSON.stringify({ ok: parsed?.ok !== false, body: inner }),
        expectedOut,
      );
    });
  }
  return [parseKlingCliResponse(provider.id, stdout, options?.outputDir ?? "")];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseKlingCliResponse(
  providerId: string,
  stdout: string,
  outputPath: string,
): VideoGenJobResult {
  const parsed = extractJsonEnvelope(stdout);
  const rootBody = asRecord(parsed?.body) ?? parsed;
  const generations = Array.isArray(rootBody?.generations) ? rootBody.generations : [];
  const firstGen = asRecord(generations[0]);
  const body = asRecord(firstGen?.result) ?? firstGen ?? rootBody;
  const timedOut = rootBody?.timedOut === true;
  const works = Array.isArray(body?.works) ? body.works : [];
  const firstWork = asRecord(works[0]);
  const sampleInfo = asRecord(firstWork?.sampleInfo);
  const workRef = typeof firstWork?.workRef === "string" ? firstWork.workRef : undefined;
  const canUpscaleFinal =
    typeof firstWork?.canUpscaleFinal === "boolean" ? firstWork.canUpscaleFinal : undefined;
  const rawCredits = body?.creditsConsumed ?? rootBody?.creditsConsumed;
  const creditsConsumed =
    typeof rawCredits === "number" && Number.isFinite(rawCredits) ? rawCredits : undefined;
  const jobId =
    typeof body?.generationId === "string"
      ? body.generationId
      : typeof body?.generation_id === "string"
        ? body.generation_id
        : typeof firstGen?.generationId === "string"
          ? firstGen.generationId
          : undefined;
  const rawStatus =
    typeof body?.status === "string"
      ? body.status.toUpperCase()
      : typeof firstGen?.status === "string"
        ? firstGen.status.toUpperCase()
        : "";
  if (parsed?.ok === false) {
    return {
      status: "failed",
      providerId,
      jobId,
      workRef,
      ...(creditsConsumed !== undefined ? { creditsConsumed } : {}),
      logs: stdout.slice(0, 2000),
    };
  }
  if (["FAILED", "FAIL", "CANCELLED", "CANCELED"].includes(rawStatus)) {
    return {
      status: "failed",
      providerId,
      jobId,
      workRef,
      ...(creditsConsumed !== undefined ? { creditsConsumed } : {}),
      logs: stdout.slice(0, 2000),
    };
  }
  const stat = outputPath ? fs.lstatSync(outputPath, { throwIfNoEntry: false }) : undefined;
  const fileExists = Boolean(stat?.isFile() && !stat.isSymbolicLink() && stat.size > 0);
  if (
    fileExists ||
    ["COMPLETED", "PARTIAL_COMPLETED", "SUCCEED", "SUCCEEDED"].includes(rawStatus)
  ) {
    return {
      status: fileExists ? "succeeded" : "running",
      providerId,
      jobId,
      outputPath: fileExists ? outputPath : undefined,
      videoUrl: typeof firstWork?.url === "string" ? firstWork.url : undefined,
      urlWithoutWatermark:
        typeof firstWork?.urlWithoutWatermark === "string"
          ? firstWork.urlWithoutWatermark
          : undefined,
      previewUrl: typeof firstWork?.previewUrl === "string" ? firstWork.previewUrl : undefined,
      previewUrlWithoutWatermark:
        typeof firstWork?.previewUrlWithoutWatermark === "string"
          ? firstWork.previewUrlWithoutWatermark
          : undefined,
      coverUrl: typeof firstWork?.coverUrl === "string" ? firstWork.coverUrl : undefined,
      ...(creditsConsumed !== undefined ? { creditsConsumed } : {}),
      sampleInfo,
      canUpscaleFinal,
      workRef,
      ...(timedOut ? { timedOut: true } : {}),
      logs: stdout.slice(0, 1500),
    };
  }
  if (timedOut) {
    return {
      status: "running",
      providerId,
      jobId,
      workRef,
      ...(creditsConsumed !== undefined ? { creditsConsumed } : {}),
      timedOut: true,
      needsReconcile: !jobId,
      logs: stdout.slice(0, 1500),
    };
  }
  return {
    status: "queued",
    providerId,
    jobId,
    workRef,
    ...(creditsConsumed !== undefined ? { creditsConsumed } : {}),
    ...(!jobId ? { needsReconcile: true } : {}),
    logs: stdout.slice(0, 1500),
  };
}

function runCommand(
  binary: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  const invocation = buildSafeSpawnInvocation(binary, args);
  return new Promise((resolve, reject) => {
    const child = execFile(
      invocation.command,
      invocation.args,
      {
        env,
        timeout: timeoutMs,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        maxBuffer: 4 * 1024 * 1024,
        signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          const outText = String(stdout ?? "");
          const errText = String(stderr ?? "");
          const wrapped = new Error(
            `${error.message}${errText.trim() ? ` | stderr: ${errText.trim().slice(0, 400)}` : ""}`,
          ) as Error & { stdout?: string; stderr?: string };
          wrapped.stdout = outText;
          wrapped.stderr = errText;
          reject(wrapped);
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
    child.stdin?.end();
  });
}

export class VideoGenProviderRegistry {
  private readonly byId = new Map<string, VideoGenProviderModule>();
  private readonly byKind = new Map<VideoProviderPlugin["kind"], VideoGenProviderModule>();

  register(module: VideoGenProviderModule, options: { asKindFallback?: boolean } = {}): void {
    this.byId.set(module.id, module);
    if (options.asKindFallback || !this.byKind.has(module.kind)) {
      this.byKind.set(module.kind, module);
    }
  }

  get(id: string): VideoGenProviderModule | undefined {
    return this.byId.get(id);
  }

  resolveForProvider(provider: VideoProviderPlugin): VideoGenProviderModule {
    const exact = this.byId.get(provider.id);
    if (exact) return exact;
    const fallback = this.byKind.get(provider.kind);
    if (fallback) return fallback;
    throw new Error(
      `No VideoGenProviderModule registered for provider '${provider.id}' (kind '${provider.kind}').`,
    );
  }

  list(): VideoGenProviderModule[] {
    return [...this.byId.values()];
  }

  probeProvider(
    provider: VideoProviderPlugin,
    env: NodeJS.ProcessEnv = process.env,
  ): VideoGenProbeResult {
    if (!provider.enabled || isToolDisabled(provider.id)) {
      return {
        available: false,
        status: "disabled",
        detail: `Video provider '${provider.id}' is disabled (enabled=false).`,
      };
    }
    try {
      return this.resolveForProvider(provider).probe(provider, env);
    } catch (error) {
      return {
        available: false,
        status: "unavailable",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export function createDefaultVideoGenProviderRegistry(
  options: DefaultVideoGenRegistryOptions = {},
): VideoGenProviderRegistry {
  const registry = new VideoGenProviderRegistry();
  const invokeMcpTool = options.callMcpTool ?? callCompanionMcpTool;

  registry.register({
    id: "kling-cli",
    kind: "cli_agent",
    probe(provider, env = process.env) {
      const resolved = resolveKlingPluginCommand(provider.command, env);
      return {
        available: Boolean(resolved),
        status: resolved ? "ready" : "optional_unconfigured",
        resolvedCommand: resolved,
        detail: resolved
          ? `kling-plugin CLI resolved at ${resolved} (region=${provider.region ?? "cn"}; login via 'kling-plugin login').`
          : "kling-plugin CLI not found on PATH or ~/.kling/bin. Install @klingai/plugin-cn or @klingai/plugin-global.",
      };
    },
    async generate(provider, input, env = process.env) {
      assertProviderEnabled(provider);
      const binary = resolveKlingPluginCommand(provider.command, env);
      if (!binary) {
        throw new Error(
          `kling-plugin CLI not found for '${provider.id}'. Install @klingai/plugin-${provider.region ?? "cn"} and run 'kling-plugin login'.`,
        );
      }
      fs.mkdirSync(path.dirname(input.outputPath), { recursive: true });
      const args = buildKlingCliArgs(input, provider);
      try {
        const { stdout } = await runCommand(
          binary,
          args,
          provider.timeoutSec * 1000,
          env,
          input.signal,
        );
        return parseKlingCliResponse(provider.id, stdout, input.outputPath);
      } catch (error) {
        const err = error as Error & { stdout?: string; stderr?: string };
        const stdout = typeof err.stdout === "string" ? err.stdout : "";
        const stderr = typeof err.stderr === "string" ? err.stderr : "";
        const partial = stdout
          ? parseKlingCliResponse(provider.id, stdout, input.outputPath)
          : undefined;
        const regexJobId =
          partial?.jobId ??
          stdout.match(/"generation(?:Id|_id)"\s*:\s*"([^"]+)"/)?.[1] ??
          stderr.match(/"generation(?:Id|_id)"\s*:\s*"([^"]+)"/)?.[1];
        const classified = classifyVideoProviderFailure({
          stdout,
          stderr,
          errorMessage: err.message,
        });
        throw new VideoGenExecutionError(`[${classified.code}] ${err.message}`, {
          providerId: provider.id,
          jobId: regexJobId,
          workRef: partial?.workRef,
          errorCode: classified.code,
          retryable: classified.retryableOnSubmit,
          retryableOnSubmit: classified.retryableOnSubmit,
          retryableOnPoll: classified.retryableOnPoll,
          needsReconcile: classified.needsReconcile ?? !regexJobId,
          retryAfterSec: classified.retryAfterSec,
          resetHint: classified.resetHint,
          fallbackHint: classified.fallbackHint,
          stdout: stdout.slice(0, 2000),
          stderr: stderr.slice(0, 1000),
        });
      }
    },
    discoverCapabilities(provider, env = process.env, opts) {
      return queryKlingWhoAmI(provider, env, opts);
    },
    pollStatus(provider, jobId, env = process.env, outputPath, opts) {
      return queryKlingTaskStatus(provider, jobId, env, outputPath, opts);
    },
    pollBatchStatus(provider, jobIds, env = process.env, opts) {
      return queryKlingTasksBatch(provider, jobIds, env, opts);
    },
    async cancelRemote(provider, jobId) {
      return {
        supported: false,
        cancelled: false,
        detail: `kling-plugin CLI for '${provider.id}' exposes no remote cancel command for generation '${jobId}'; local tracking marked cancelled only.`,
      };
    },
    listProviderAssets(provider, kind, env = process.env, opts) {
      return listKlingAssets(provider, kind, env, opts);
    },
  });

  registry.register(
    {
      id: "cli-video-default",
      kind: "cli_agent",
      probe(provider) {
        const cmd = provider.command?.trim();
        const resolved = cmd
          ? path.isAbsolute(cmd)
            ? fs.statSync(cmd, { throwIfNoEntry: false })?.isFile()
              ? cmd
              : undefined
            : resolveCommandOnPath(cmd)
          : undefined;
        return {
          available: false,
          status: "unavailable",
          resolvedCommand: resolved,
          detail: resolved
            ? `CLI video provider '${provider.id}' binary resolved at ${resolved}, but no dedicated CLI runner is registered (built-in CLI video runner: ['kling-cli']).`
            : `CLI video provider '${provider.id}' has no dedicated CLI runner and binary '${cmd ?? "(unset)"}' was not found on PATH.`,
        };
      },
      async generate(provider) {
        assertProviderEnabled(provider);
        throw new Error(
          `[UNIMPLEMENTED_CLI_VIDEO_RUNNER] No dedicated CLI runner registered for video provider '${provider.id}'. Built-in CLI video runner: ['kling-cli']. Register a custom VideoGenProviderModule in VideoGenProviderRegistry for '${provider.id}'.`,
        );
      },
    },
    { asKindFallback: true },
  );

  registry.register(
    {
      id: "mcp-video-default",
      kind: "mcp_tool",
      probe(provider, _env = process.env) {
        if (provider.transport === "http") {
          const available = Boolean(provider.url);
          return {
            available,
            status: available ? "ready" : "optional_unconfigured",
            detail: available
              ? `HTTP MCP video endpoint configured: ${provider.url}`
              : "HTTP MCP video provider has no url configured.",
          };
        }
        const resolved = provider.command
          ? path.isAbsolute(provider.command)
            ? fs.statSync(provider.command, { throwIfNoEntry: false })?.isFile()
              ? provider.command
              : undefined
            : resolveCommandOnPath(provider.command)
          : undefined;
        return {
          available: Boolean(resolved),
          status: resolved ? "ready" : "optional_unconfigured",
          resolvedCommand: resolved,
          detail: resolved
            ? `Stdio MCP video launcher ready: ${resolved} (${provider.mcpToolName ?? "run_workflow"})`
            : `MCP video launcher '${provider.command ?? "(unset)"}' not found on PATH.`,
        };
      },
      async generate(provider, input) {
        assertProviderEnabled(provider);
        const toolName = provider.mcpToolName?.trim() || "run_workflow";
        const transport = provider.transport ?? (provider.url ? "http" : "stdio");
        const endpoint: CompanionMcpEndpoint = {
          id: provider.id,
          pool: "videoProviders",
          enabled: provider.enabled,
          transport,
          command: provider.command,
          args: provider.args ?? [],
          url: provider.url,
          env: provider.env,
          passEnv: provider.passEnv,
          timeoutSec: provider.timeoutSec,
        };
        const toolArgs = expandMcpVideoArgs(provider, input);
        const resolvedOutput = path.resolve(input.outputPath);
        fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });

        let result: Awaited<ReturnType<typeof callCompanionMcpTool>>;
        try {
          result = await invokeMcpTool(endpoint, toolName, toolArgs, {
            clientName: "videocreator-video-diffusion-client",
            signal: input.signal,
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const classified = classifyVideoProviderFailure({ errorMessage: msg });
          throw new VideoGenExecutionError(
            `[${classified.code}] MCP video tool '${provider.id}/${toolName}' failed: ${msg}`,
            {
              providerId: provider.id,
              errorCode: classified.code,
              retryable: classified.retryableOnSubmit,
              retryableOnSubmit: classified.retryableOnSubmit,
              retryableOnPoll: classified.retryableOnPoll,
              needsReconcile: classified.needsReconcile,
              retryAfterSec: classified.retryAfterSec,
              resetHint: classified.resetHint,
              fallbackHint: classified.fallbackHint,
            },
          );
        }
        if (result.isError) {
          const classified = classifyVideoProviderFailure({
            stdout: result.text,
            errorMessage: result.text.slice(0, 400),
            operationKind: "submit",
          });
          throw new VideoGenExecutionError(
            `[${classified.code}] MCP video tool '${provider.id}/${toolName}' returned error: ${result.text.slice(0, 400) || "(no text returned)"}`,
            {
              providerId: provider.id,
              errorCode: classified.code,
              retryable: classified.retryableOnSubmit,
              retryableOnSubmit: classified.retryableOnSubmit,
              retryableOnPoll: classified.retryableOnPoll,
              needsReconcile: classified.needsReconcile,
              retryAfterSec: classified.retryAfterSec,
              resetHint: classified.resetHint,
              fallbackHint: classified.fallbackHint,
              stdout: result.text.slice(0, 2000),
            },
          );
        }

        if (!isNonEmptyLocalFile(resolvedOutput)) {
          let copied = false;
          for (const candidate of [
            ...collectMcpVideoPaths(result.structuredContent),
            ...collectMcpTextPaths(result.text),
          ]) {
            if (!isNonEmptyLocalFile(candidate)) continue;
            if (!hasValidVideoContainer(candidate)) continue;
            const resolvedCandidate = path.resolve(candidate);
            if (resolvedCandidate !== resolvedOutput) {
              fs.copyFileSync(resolvedCandidate, resolvedOutput);
            }
            copied = true;
            break;
          }
          if (!copied || !isNonEmptyLocalFile(resolvedOutput)) {
            throw new Error(
              `MCP video tool '${provider.id}/${toolName}' produced no usable video file at '${input.outputPath}'. Response: ${result.text.slice(0, 400) || "(empty)"}`,
            );
          }
        } else if (!hasValidVideoContainer(resolvedOutput)) {
          throw new Error(
            `MCP video tool '${provider.id}/${toolName}' wrote an invalid video container at '${input.outputPath}'.`,
          );
        }

        const mcpMeta = extractMcpVideoMetadata(result.structuredContent, result.text);
        return {
          providerId: provider.id,
          status: "succeeded",
          outputPath: input.outputPath,
          ...(mcpMeta.jobId ? { jobId: mcpMeta.jobId } : {}),
          ...(mcpMeta.workRef ? { workRef: mcpMeta.workRef } : {}),
          ...(mcpMeta.videoUrl ? { videoUrl: mcpMeta.videoUrl } : {}),
          ...(mcpMeta.sampleInfo ? { sampleInfo: mcpMeta.sampleInfo } : {}),
          ...(mcpMeta.canUpscaleFinal !== undefined
            ? { canUpscaleFinal: mcpMeta.canUpscaleFinal }
            : {}),
          ...(mcpMeta.seed !== undefined ? { seed: mcpMeta.seed } : {}),
          logs: result.text || undefined,
        };
      },
      async pollStatus(provider, jobId, _env, outputPath, opts) {
        assertProviderEnabled(provider);
        const statusTool = provider.mcpStatusToolName?.trim();
        if (!statusTool) {
          throw new VideoGenExecutionError(
            `MCP video provider '${provider.id}' has no mcpStatusToolName configured for remote polling.`,
            { providerId: provider.id, jobId, errorCode: "PROVIDER_ERROR", retryable: false },
          );
        }
        const transport = provider.transport ?? (provider.url ? "http" : "stdio");
        const endpoint: CompanionMcpEndpoint = {
          id: provider.id,
          pool: "videoProviders",
          enabled: provider.enabled,
          transport,
          command: provider.command,
          args: provider.args ?? [],
          url: provider.url,
          env: provider.env,
          passEnv: provider.passEnv,
          timeoutSec: provider.timeoutSec,
        };
        const result = await invokeMcpTool(
          endpoint,
          statusTool,
          { job_id: jobId, jobId },
          {
            clientName: "videocreator-video-diffusion-client",
            signal: opts?.signal,
          },
        );
        if (result.isError) {
          const classified = classifyVideoProviderFailure({
            stdout: result.text,
            operationKind: "poll",
          });
          throw new VideoGenExecutionError(`[${classified.code}] ${result.text.slice(0, 300)}`, {
            providerId: provider.id,
            jobId,
            errorCode: classified.code,
            retryable: classified.retryableOnPoll,
          });
        }
        const mcpMeta = extractMcpVideoMetadata(result.structuredContent, result.text);
        const candidate = [
          ...collectMcpVideoPaths(result.structuredContent),
          ...collectMcpTextPaths(result.text),
        ].find((p) => isNonEmptyLocalFile(p) && hasValidVideoContainer(p));
        let finalOut: string | undefined;
        if (candidate && outputPath) {
          fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
          if (path.resolve(candidate) !== path.resolve(outputPath)) {
            fs.copyFileSync(candidate, outputPath);
          }
          finalOut = outputPath;
        }
        const envelope = asRecord(result.structuredContent) ?? extractJsonEnvelope(result.text);
        const rawStatus = String(envelope?.status ?? "").toUpperCase();
        const status: VideoGenJobResult["status"] = finalOut
          ? "succeeded"
          : ["FAILED", "FAIL", "CANCELLED", "CANCELED"].includes(rawStatus)
            ? "failed"
            : ["RUNNING", "PROCESSING"].includes(rawStatus)
              ? "running"
              : ["COMPLETED", "SUCCEEDED"].includes(rawStatus)
                ? "running"
                : "queued";
        return {
          status,
          providerId: provider.id,
          jobId: mcpMeta.jobId ?? jobId,
          ...(finalOut ? { outputPath: finalOut } : {}),
          ...(mcpMeta.workRef ? { workRef: mcpMeta.workRef } : {}),
          ...(mcpMeta.videoUrl ? { videoUrl: mcpMeta.videoUrl } : {}),
          ...(mcpMeta.sampleInfo ? { sampleInfo: mcpMeta.sampleInfo } : {}),
          ...(mcpMeta.canUpscaleFinal !== undefined
            ? { canUpscaleFinal: mcpMeta.canUpscaleFinal }
            : {}),
          ...(mcpMeta.seed !== undefined ? { seed: mcpMeta.seed } : {}),
          logs: result.text || undefined,
        };
      },
      async cancelRemote(provider, jobId, _env, opts) {
        const cancelTool = provider.mcpCancelToolName?.trim();
        if (!cancelTool) {
          return {
            supported: false,
            cancelled: false,
            detail: `MCP video provider '${provider.id}' has no mcpCancelToolName configured; local tracking marked cancelled only.`,
          };
        }
        const transport = provider.transport ?? (provider.url ? "http" : "stdio");
        const endpoint: CompanionMcpEndpoint = {
          id: provider.id,
          pool: "videoProviders",
          enabled: provider.enabled,
          transport,
          command: provider.command,
          args: provider.args ?? [],
          url: provider.url,
          env: provider.env,
          passEnv: provider.passEnv,
          timeoutSec: provider.timeoutSec,
        };
        const result = await invokeMcpTool(
          endpoint,
          cancelTool,
          { job_id: jobId, jobId },
          {
            clientName: "videocreator-video-diffusion-client",
            signal: opts?.signal,
          },
        );
        return {
          supported: true,
          cancelled: !result.isError,
          detail:
            result.text.slice(0, 300) ||
            (result.isError ? "Remote cancel failed." : "Remote cancel sent."),
        };
      },
    },
    { asKindFallback: true },
  );

  registry.register(
    {
      id: "external-brain-video-default",
      kind: "external_brain_agent",
      probe(provider) {
        return {
          available: true,
          status: "ready",
          detail: `Delegates video generation for '${provider.id}' to the external Brain.`,
        };
      },
      async generate(provider, input) {
        assertProviderEnabled(provider);
        return {
          status: "delegate_to_brain",
          providerId: provider.id,
          outputPath: input.outputPath,
          logs: `Delegate ${input.mode} video clip generation to external Brain and ingest via import_asset.`,
        };
      },
    },
    { asKindFallback: true },
  );

  registry.register(createHttpApiVideoProviderModule(), { asKindFallback: true });
  registry.register(createGoogleFlowVideoProviderModule());
  registry.register(createComfyUiHttpVideoProviderModule());

  return registry;
}

export const defaultVideoGenProviderRegistry = createDefaultVideoGenProviderRegistry();
