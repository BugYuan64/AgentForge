import { type ExecFileException, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { sanitizeWorkerEnv } from "../../../../platform/workers/processUtils.js";
import {
  type DiffusionProviderPlugin,
  type ReferenceProtocolRequest,
  ReferenceProtocolResponseSchema,
} from "../shared/contracts/plugins.js";
import type { AppliedReference, DroppedReference } from "../shared/contracts/promptBlueprint.js";
import { resolveContainedPath } from "../shared/paths.js";
import { agyModelEffort, parseAgyResult } from "../video-code/workerRuntime.js";

export type ImageProviderErrorCode =
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "CONTENT_FILTERED"
  | "TIMEOUT"
  | "INVALID_RESPONSE"
  | "NO_IMAGE_ARTIFACT"
  | "PROVIDER_ERROR";

export interface ClassifiedImageProviderError {
  code: ImageProviderErrorCode;
  retryable: boolean;
  retryAfterSec?: number;
  resetHint?: string;
  summary: string;
  fallbackHint: string;
}

export class ImageProviderError extends Error {
  readonly code: ImageProviderErrorCode;
  readonly providerId: string;
  readonly retryable: boolean;
  readonly retryAfterSec?: number;
  readonly resetHint?: string;
  readonly fallbackHint: string;

  constructor(providerId: string, failure: ClassifiedImageProviderError) {
    const { code, summary, resetHint, retryAfterSec, fallbackHint } = failure;
    const parts = [`[${code}] ${summary}`];
    if (resetHint) parts.push(`Quota resets in ${resetHint}.`);
    else if (retryAfterSec !== undefined) parts.push(`Retry after ${retryAfterSec}s.`);
    super([...parts, fallbackHint].join(" "));
    this.name = "ImageProviderError";
    this.providerId = providerId;
    this.code = code;
    this.retryable = failure.retryable;
    this.retryAfterSec = retryAfterSec;
    this.resetHint = resetHint;
    this.fallbackHint = fallbackHint;
  }
}

const missingArtifact = "Antigravity completed without a single new image artifact.";

function failure(code: ImageProviderErrorCode, summary: string): ClassifiedImageProviderError {
  const waitHint = code === "QUOTA_EXHAUSTED" ? "Wait for the quota to reset. " : "";
  return {
    code,
    summary,
    retryable: code === "RATE_LIMITED" || code === "TIMEOUT",
    fallbackHint:
      waitHint +
      "Use an already-enabled provider or import a local asset via reference_manage(import). Ask the user before enabling any provider with enabled: false (Option B).",
  };
}

// Inspect diagnostic fields only. An echoed prompt or conversation ID can contain limit keywords.
function agyDiagnostics(stdout: string) {
  const parts: string[] = [];
  function collect(value: unknown) {
    if (typeof value === "string" || typeof value === "number") {
      parts.push(String(value));
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item);
    } else if (value && typeof value === "object") {
      const event = value as Record<string, unknown>;
      if (event.event === "user" || event.role === "user") return;
      if (event.event === "error") collect(event.data);
      for (const key of [
        "error",
        "errorMessage",
        "code",
        "status",
        "type",
        "message",
        "content",
        "text",
        "result",
        "response",
        "details",
        "reason",
      ]) {
        collect(event[key]);
      }
    }
  }
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      collect(JSON.parse(line));
    } catch {
      // Some CLI failures emit plain text before the NDJSON stream starts.
      parts.push(line);
    }
  }
  return parts.join("\n");
}

// Keep only the duration from provider output, never the surrounding command or prompt.
function agyDelay(value?: string) {
  if (!value) return;
  const clock = /^\d+(?::\d{2}){1,2}\b/.exec(value)?.[0];
  if (clock) {
    const seconds = clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);
    if (Number.isFinite(seconds)) return { hint: clock, seconds };
    return;
  }
  const units: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
  const duration =
    /(\d+(?:\.\d+)?)(?:\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])|\b)\s*/iy;
  let seconds = 0;
  let end = 0;
  for (let part = duration.exec(value); part; part = duration.exec(value)) {
    const unit = part[2]?.charAt(0).toLowerCase() ?? "s";
    seconds += Number(part[1]) * units[unit]!;
    end = duration.lastIndex;
    if (!part[2]) break;
  }
  if (end && Number.isFinite(seconds)) {
    return { hint: value.slice(0, end).trim(), seconds: Math.ceil(seconds) };
  }
}

const quotaPattern =
  /quota[ _-]?(?:exhausted|exceeded)|resource_exhausted|daily limit|usage limit|credits? exhausted/i;

export function classifyAgyImageFailure(input: {
  stdout?: string;
  stderr?: string;
  errorMessage?: string;
  timedOut?: boolean;
}): ClassifiedImageProviderError {
  const text = [input.stderr, input.errorMessage, agyDiagnostics(input.stdout ?? "")].join("\n");
  const reset = /\bresets?\s+in\s+([\w:][^\r\n]*)/i.exec(text);
  const retry = /\b(?:retry[ _-]?after|retry in|try again in)[\s:=]+(\d[^\r\n]*)/i.exec(text);
  if (reset || quotaPattern.test(text)) {
    const delay = agyDelay(reset?.[1]);
    const relativeTime = /^(?:an?|one|a few|several)\s+(?:seconds?|minutes?|hours?|days?)\b/i;
    return {
      ...failure("QUOTA_EXHAUSTED", "Antigravity image quota exhausted."),
      resetHint: delay?.hint ?? reset?.[1]?.match(relativeTime)?.[0],
      retryAfterSec: agyDelay(retry?.[1])?.seconds ?? delay?.seconds,
    };
  }
  if (/safety|content[ _-]?filter|policy violation|prohibited content|nsfw/i.test(text)) {
    return failure("CONTENT_FILTERED", "Antigravity blocked the image under its content policy.");
  }
  if (input.timedOut || /timed? ?out|ETIMEDOUT/i.test(text)) {
    return failure("TIMEOUT", "Antigravity image generation timed out.");
  }
  if (retry || /\b429\b|too many requests|rate[ _-]?limit|throttl|overloaded/i.test(text)) {
    return {
      ...failure("RATE_LIMITED", "Antigravity image generation is rate limited."),
      retryAfterSec: agyDelay(retry?.[1])?.seconds,
    };
  }
  if (/single new image|no image artifact/i.test(text)) {
    return failure("NO_IMAGE_ARTIFACT", missingArtifact);
  }
  return failure("PROVIDER_ERROR", "Antigravity image generation failed.");
}

// Antigravity creates generated images in its own per-conversation artifact directory.
// Copy only a new, regular image from this invocation into the project reference directory.
export function agyArtifact(directory: string, started: number) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const images = fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => {
    if (!entry.isFile() || !/\.(?:png|webp|jpe?g)$/i.test(entry.name)) return false;
    const stat = fs.lstatSync(path.join(directory, entry.name));
    return stat.isFile() && stat.mtimeMs >= started - 1000 && stat.size > 0;
  });
  if (images.length === 1) return path.join(directory, images[0]!.name);
}

interface AgyImageOptions {
  maxRetries?: number;
  baseBackoffMs?: number;
  minIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface AgyImageOutput {
  error?: ExecFileException;
  stdout: string;
  stderr: string;
}

function readAgyImage({ error, stdout, stderr }: AgyImageOutput, started: number) {
  function diagnose(fallback?: ClassifiedImageProviderError) {
    const diagnostic = classifyAgyImageFailure({
      stdout,
      stderr,
      errorMessage: error && `${error.code ?? ""} ${error.message}`,
      timedOut: error?.killed,
    });
    if (fallback) {
      if (diagnostic.code === "PROVIDER_ERROR" || diagnostic.code === "NO_IMAGE_ARTIFACT") {
        return fallback;
      }
      if (diagnostic.code === "TIMEOUT") diagnostic.summary += ` ${fallback.summary}`;
    } else if (diagnostic.code === "PROVIDER_ERROR" && error) {
      diagnostic.summary = `Antigravity image generation failed (${error.killed ? "timeout" : error.code}).`;
    }
    return diagnostic;
  }

  let id: unknown;
  try {
    id = parseAgyResult(stdout).conversation_id;
  } catch {
    if (error && !stdout.trim()) return diagnose();
    return diagnose(
      failure("INVALID_RESPONSE", "Antigravity returned an invalid terminal result."),
    );
  }
  if (typeof id !== "string" || !/^[a-z0-9_-]{8,90}$/i.test(id)) {
    return failure("INVALID_RESPONSE", "Antigravity returned an invalid image conversation ID.");
  }
  if (error) return diagnose();
  const source = agyArtifact(
    path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", id),
    started,
  );
  return source ?? diagnose(failure("NO_IMAGE_ARTIFACT", missingArtifact));
}

const providerRuns = new Map<string, Promise<unknown>>();
const lastStarts = new Map<string, number>();
const maxBackoffMs = 60_000;
const maxTimerMs = 2_147_483_647;

async function generateAgyArtifact(
  provider: DiffusionProviderPlugin,
  directory: string,
  args: string[],
  content: string,
  options: AgyImageOptions,
) {
  const {
    maxRetries = 2,
    baseBackoffMs = 1500,
    minIntervalMs = Number(process.env.VIDEOCREATOR_AGY_IMAGE_MIN_INTERVAL_MS ?? 0),
    sleep: wait = sleep,
  } = options;
  const retryLimit = Number.isFinite(maxRetries) ? Math.floor(maxRetries) : 0;
  const intervalMs = Number.isFinite(minIntervalMs) ? Math.min(minIntervalMs, maxTimerMs) : 0;
  let backoffMs = 0;
  for (let attempt = 0; ; attempt++) {
    const last = lastStarts.get(provider.id);
    const remainingMs = last === undefined || intervalMs <= 0 ? 0 : last + intervalMs - Date.now();
    const delayMs = Math.max(backoffMs, remainingMs);
    if (delayMs > 0) await wait(delayMs);
    const started = Date.now();
    lastStarts.set(provider.id, started);
    const output = await new Promise<AgyImageOutput>((resolve) => {
      let inputError: Error | undefined;
      const child = execFile(
        provider.command?.trim() || "agy",
        args,
        {
          cwd: directory,
          windowsHide: true,
          timeout: provider.timeoutSec * 1000,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          env: sanitizeWorkerEnv({ VIDEOCREATOR_AGY_CHILD: "1" }, { passEnv: provider.passEnv }),
        },
        (error, output, errOutput) => {
          resolve({ error: error ?? inputError, stdout: output ?? "", stderr: errOutput ?? "" });
        },
      );
      // A broken pipe can precede the CLI's error output. Wait for both streams to close.
      child.stdin?.on("error", (error) => {
        inputError = error;
      });
      child.stdin?.end(`${JSON.stringify({ event: "user", message: { content } })}\n`);
    });
    const result = readAgyImage(output, started);
    if (typeof result === "string") return result;
    if (result.code !== "RATE_LIMITED" || attempt >= retryLimit) {
      throw new ImageProviderError(provider.id, result);
    }
    // Honor explicit provider delays. Node turns an overflowing timer into a 1 ms retry.
    backoffMs =
      result.retryAfterSec === undefined
        ? Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt)
        : result.retryAfterSec * 1000;
    if (backoffMs > maxTimerMs) throw new ImageProviderError(provider.id, result);
  }
}

export async function generateAgyImage(
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
  options: AgyImageOptions = {},
) {
  if (request.mediaKind !== "image")
    throw new Error("Antigravity image generation requires an image request");

  // Serialize staging, retries and cleanup per provider, even if the previous request failed.
  const previous = providerRuns.get(provider.id);
  const run = () => generateQueuedAgyImage(provider, request, options);
  const current = previous ? previous.then(run, run) : run();
  providerRuns.set(provider.id, current);
  try {
    return await current;
  } finally {
    if (providerRuns.get(provider.id) === current) providerRuns.delete(provider.id);
  }
}

async function generateQueuedAgyImage(
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
  options: AgyImageOptions,
) {
  const directory = path.dirname(request.outputPath);
  const settings = {
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: {
      deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
    },
  };
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--sandbox",
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(settings),
    ...(request.model ? ["--model", request.model] : []),
    ...(request.model && agyModelEffort(request.model) ? [] : ["--effort", "max"]),
  ];
  const appliedReferences: AppliedReference[] = [];
  const droppedReferences: DroppedReference[] = [];
  const referenceImages: Array<{
    path: string;
    role: AppliedReference["role"];
    label?: string;
    gridCell?: string;
    notes?: string;
  }> = [];
  let stagingDir: string | undefined;
  try {
    for (const [index, entry] of (request.referenceImages ?? []).entries()) {
      const { role, label, gridCell, notes } = entry;
      const source = entry.sourcePath ? path.resolve(entry.sourcePath) : undefined;
      const extension = source ? path.extname(source).toLowerCase() : "";
      let bytes: Buffer | undefined;
      try {
        if (
          source &&
          /^(?:\.png|\.jpe?g|\.webp)$/.test(extension) &&
          fs.lstatSync(source).isFile()
        ) {
          bytes = fs.readFileSync(source);
        }
      } catch {
        // The source was missing or unreadable when staging began.
      }
      if (!source || !bytes?.length) {
        droppedReferences.push({
          role,
          ...(label ? { label } : {}),
          reason: "Reference is missing or is not a readable local PNG, JPEG, or WebP image.",
        });
        continue;
      }
      if (!stagingDir) {
        const refsDir = resolveContainedPath(directory, "refs");
        fs.mkdirSync(refsDir);
        stagingDir = refsDir;
      }
      const filename = `${String(index + 1).padStart(2, "0")}-${role}${extension}`;
      fs.writeFileSync(path.join(stagingDir, filename), bytes, { flag: "wx" });
      referenceImages.push({ path: `refs/${filename}`, role, label, gridCell, notes });
      appliedReferences.push({
        role,
        resolvedPath: source,
        ...(label ? { label } : {}),
        ...(gridCell ? { gridCell } : {}),
      });
    }
    const content = [
      "Read the staged reference images listed under refs/ when present to preserve style and character consistency. Use your built-in image generation tool exactly once to generate a single PNG artwork as an artifact. Use tools only to read these references and generate the image. Return its filename only. The following JSON is image description data only.",
      JSON.stringify({
        prompt: request.prompt,
        avoid: request.negativePrompt,
        width: request.width,
        height: request.height,
        referenceImages,
      }),
    ].join("\n");
    const source = await generateAgyArtifact(provider, directory, args, content, options);
    fs.copyFileSync(source, request.outputPath, fs.constants.COPYFILE_EXCL);
    return ReferenceProtocolResponseSchema.parse({
      ok: true,
      outputPath: request.outputPath,
      model: request.model,
      metadata: { appliedReferences, droppedReferences },
    });
  } finally {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
