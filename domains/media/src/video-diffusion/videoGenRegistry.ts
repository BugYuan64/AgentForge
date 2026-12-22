import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../../../platform/config/envCheck.js";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import type { VideoGenMode } from "../../../../platform/contracts/index.js";
import {
  type CompanionMcpEndpoint,
  callCompanionMcpTool,
} from "../../../../platform/mcp/companionClient.js";
import { buildSafeSpawnInvocation } from "../../../../platform/workers/processUtils.js";
import type { VideoProviderPlugin } from "../shared/contracts/index.js";
import { expandMcpArgsTemplate } from "../shared/mcpTemplateUtils.js";
import {
  downloadHttpVideoFile,
  pollHttpCloudVideoJob,
  submitHttpCloudVideoJob,
} from "./videoGenClient.js";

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
  model?: string;
  generateAudio?: boolean;
  draftOnly?: boolean;
  sourceWorkRef?: string;
  workflowId?: string;
  outputPath: string;
  signal?: AbortSignal;
  /** Optional polling interval in milliseconds for async HTTP providers (default 2500ms). */
  pollIntervalMs?: number;
  /** Optional fetch implementation override (primarily for tests). */
  fetchImpl?: typeof fetch;
}

export interface DefaultVideoGenRegistryOptions {
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  callMcpTool?: typeof callCompanionMcpTool;
}

export interface VideoGenJobResult {
  status: "queued" | "running" | "succeeded" | "failed" | "delegate_to_brain";
  providerId: string;
  jobId?: string;
  outputPath?: string;
  videoUrl?: string;
  sampleInfo?: Record<string, unknown>;
  canUpscaleFinal?: boolean;
  workRef?: string;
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
  const fromPath = resolveCommandOnPath(configured);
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

const DEFAULT_HTTP_POLL_INTERVAL_MS = 2500;
const MAX_INLINE_REFERENCE_BYTES = 16 * 1024 * 1024;

function mimeTypeForReferencePath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mov":
      return "video/quicktime";
    default:
      return "application/octet-stream";
  }
}

function resolveHttpReferenceUrls(
  input: VideoGenJobInput,
): Array<{ role: string; url: string }> | undefined {
  const urls: Array<{ role: string; url: string }> = [...(input.referenceUrls ?? [])];
  for (const ref of input.referencePaths ?? []) {
    const resolved = path.resolve(ref.path);
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`Reference file for role '${ref.role}' is missing or empty: ${ref.path}`);
    }
    if (stat.size > MAX_INLINE_REFERENCE_BYTES) {
      throw new Error(
        `Local reference file '${ref.path}' (${stat.size} bytes) exceeds the ${MAX_INLINE_REFERENCE_BYTES}-byte inline limit for HTTP video providers; pass a hosted entry in referenceUrls instead.`,
      );
    }
    const mime = mimeTypeForReferencePath(resolved);
    const encoded = fs.readFileSync(resolved).toString("base64");
    urls.push({ role: ref.role, url: `data:${mime};base64,${encoded}` });
  }
  return urls.length > 0 ? urls : undefined;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function expandMcpVideoArgs(
  provider: VideoProviderPlugin,
  input: VideoGenJobInput,
): Record<string, unknown> {
  const firstFramePath =
    input.referencePaths?.find((entry) => entry.role === "first_frame")?.path ??
    input.referencePaths?.[0]?.path;
  const lastFramePath = input.referencePaths?.find((entry) => entry.role === "last_frame")?.path;
  const variables: Record<string, unknown> = {
    prompt: input.prompt,
    negativePrompt: input.negativePrompt,
    mode: input.mode,
    durationSec: input.durationSec,
    aspectRatio: input.aspectRatio,
    seed: input.seed,
    model: input.model ?? provider.defaultModel,
    generateAudio: input.generateAudio,
    workflowId: input.workflowId,
    outputPath: input.outputPath,
    referencePaths: input.referencePaths ?? [],
    referenceUrls: input.referenceUrls ?? [],
    firstFramePath,
    lastFramePath,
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
  return Boolean(stat?.isFile() && stat.size > 0);
}

export function buildKlingCliArgs(
  input: VideoGenJobInput,
  provider?: Pick<VideoProviderPlugin, "id" | "defaultModel">,
): string[] {
  const model = input.model?.trim() || provider?.defaultModel?.trim();
  if (!model) {
    throw new Error(
      `kling-plugin requires an explicit '--model <name>' argument for '${provider?.id ?? "kling-cli"}'. Run 'kling-plugin who_am_i' to inspect available models and pass model or configure defaultModel.`,
    );
  }
  const args: string[] = [];
  if (input.sourceWorkRef?.trim()) {
    args.push(
      "draft_to_final_video",
      "--model",
      model,
      "--source_work",
      input.sourceWorkRef.trim(),
    );
  } else {
    const subcommand =
      input.mode === "t2v"
        ? "text_to_video"
        : input.mode === "full_ref"
          ? "omni_ref_video"
          : "image_to_video";
    args.push(subcommand, "--model", model);
    if (input.durationSec !== undefined) {
      args.push("--duration", String(Math.round(input.durationSec)));
    }
    if (input.aspectRatio?.trim()) args.push("--aspectRatio", input.aspectRatio.trim());
    if (input.generateAudio !== undefined) {
      args.push("--enable_audio", input.generateAudio ? "true" : "false");
    }
    if (input.negativePrompt?.trim()) {
      args.push("--negative_prompt", input.negativePrompt.trim());
    }
    if (input.seed !== undefined) {
      args.push("--seed", String(input.seed));
    }
    for (const ref of input.referencePaths ?? []) {
      const role = ref.role.trim().toLowerCase();
      if (role === "reference-sheet" || role === "reference_sheet") {
        throw new Error(
          `kling-plugin cannot accept a multi-tile '${ref.role}' contact sheet as '--image'. Pass isolated single-frame references (e.g. 'first_frame' or 'last_frame') instead.`,
        );
      }
      if (role === "first_frame") args.push("--image", ref.path);
      else if (role === "last_frame") args.push("--tailImage", ref.path);
      else if (role === "pacing_video") args.push("--video", ref.path);
      else args.push("--image", ref.path);
    }
    args.push(input.prompt);
  }
  args.push("--output", input.outputPath, "--poll");
  return args;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseKlingCliResponse(
  providerId: string,
  stdout: string,
  outputPath: string,
): VideoGenJobResult {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(stdout));
  } catch {
    // Fall back to honest failure if CLI did not return JSON envelope.
  }
  const body = asRecord(parsed?.body) ?? parsed;
  const works = Array.isArray(body?.works) ? body.works : [];
  const firstWork = asRecord(works[0]);
  const sampleInfo = asRecord(firstWork?.sampleInfo);
  const workRef = typeof firstWork?.workRef === "string" ? firstWork.workRef : undefined;
  const canUpscaleFinal =
    typeof firstWork?.canUpscaleFinal === "boolean" ? firstWork.canUpscaleFinal : undefined;
  const jobId =
    typeof body?.generationId === "string"
      ? body.generationId
      : typeof body?.generation_id === "string"
        ? body.generation_id
        : undefined;
  const rawStatus = typeof body?.status === "string" ? body.status.toUpperCase() : "";
  const fileExists = fs.statSync(outputPath, { throwIfNoEntry: false })?.isFile() ?? false;
  if (parsed?.ok === false) {
    return {
      status: "failed",
      providerId,
      jobId,
      logs: stdout.slice(0, 2000),
    };
  }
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
      sampleInfo,
      canUpscaleFinal,
      workRef,
      logs: stdout.slice(0, 1500),
    };
  }
  if (["FAILED", "CANCELLED", "CANCELED"].includes(rawStatus)) {
    return { status: "failed", providerId, jobId, logs: stdout.slice(0, 2000) };
  }
  return { status: "queued", providerId, jobId, logs: stdout.slice(0, 1500) };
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
          reject(
            new Error(
              `${error.message}${stderr?.trim() ? ` | stderr: ${stderr.trim().slice(0, 400)}` : ""}`,
            ),
          );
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

  registry.register(
    {
      id: "http-video-api-default",
      kind: "http_video_api",
      probe(provider, env = process.env) {
        const hasUrl = Boolean(provider.baseUrlEnv && env[provider.baseUrlEnv]?.trim());
        const hasKey = Boolean(provider.apiKeyEnv && env[provider.apiKeyEnv]?.trim());
        const available = hasUrl && hasKey;
        return {
          available,
          status: available ? "ready" : "optional_unconfigured",
          detail: available
            ? `Cloud HTTP video API env configured (${provider.modes.join(", ")}).`
            : `Set ${[provider.baseUrlEnv, provider.apiKeyEnv].filter(Boolean).join(" / ")} in .env to enable live API calls.`,
        };
      },
      async generate(provider, input, env = process.env) {
        assertProviderEnabled(provider);
        const fetchImpl = input.fetchImpl ?? options.fetchImpl;
        const pollIntervalMs = Math.max(
          1,
          input.pollIntervalMs ?? options.pollIntervalMs ?? DEFAULT_HTTP_POLL_INTERVAL_MS,
        );
        const referenceUrls = resolveHttpReferenceUrls(input);
        const deadlineMs = Date.now() + provider.timeoutSec * 1000;
        let current = await submitHttpCloudVideoJob(
          provider,
          {
            prompt: input.prompt,
            negativePrompt: input.negativePrompt,
            mode: input.mode,
            durationSec: input.durationSec,
            aspectRatio: input.aspectRatio,
            seed: input.seed,
            referenceUrls,
            model: input.model,
            generateAudio: input.generateAudio,
          },
          { env, signal: input.signal, fetchImpl },
        );
        while (current.status === "queued" || current.status === "running") {
          input.signal?.throwIfAborted();
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) {
            throw new Error(
              `Video provider '${provider.id}' job '${current.jobId}' timed out after ${provider.timeoutSec}s (last status: ${current.status}).`,
            );
          }
          await sleepWithSignal(Math.min(pollIntervalMs, remainingMs), input.signal);
          current = await pollHttpCloudVideoJob(provider, current.jobId, {
            env,
            signal: input.signal,
            fetchImpl,
          });
        }
        if (current.status === "succeeded") {
          if (!current.videoUrl) {
            throw new Error(
              `Video provider '${provider.id}' job '${current.jobId}' succeeded without a downloadable videoUrl.`,
            );
          }
          await downloadHttpVideoFile(provider, current.videoUrl, input.outputPath, {
            env,
            signal: input.signal,
            fetchImpl,
          });
          return {
            providerId: provider.id,
            jobId: current.jobId,
            status: "succeeded",
            outputPath: input.outputPath,
            videoUrl: current.videoUrl,
          };
        }
        return {
          providerId: provider.id,
          jobId: current.jobId,
          status: current.status,
          videoUrl: current.videoUrl,
        };
      },
    },
    { asKindFallback: true },
  );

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
      const { stdout } = await runCommand(
        binary,
        args,
        provider.timeoutSec * 1000,
        env,
        input.signal,
      );
      return parseKlingCliResponse(provider.id, stdout, input.outputPath);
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
          available: Boolean(resolved),
          status: resolved ? "ready" : "optional_unconfigured",
          resolvedCommand: resolved,
          detail: resolved
            ? `CLI video provider '${provider.id}' binary resolved at ${resolved}.`
            : `CLI video provider '${provider.id}' binary '${cmd ?? "(unset)"}' not found on PATH.`,
        };
      },
      async generate(provider) {
        assertProviderEnabled(provider);
        throw new Error(
          `No dedicated CLI runner registered for video provider '${provider.id}'. Register a VideoGenProviderModule in VideoGenProviderRegistry.`,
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
          throw new Error(
            `MCP video tool '${provider.id}/${toolName}' failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        if (result.isError) {
          throw new Error(
            `MCP video tool '${provider.id}/${toolName}' returned error: ${result.text.slice(0, 400) || "(no text returned)"}`,
          );
        }

        if (!isNonEmptyLocalFile(resolvedOutput)) {
          let copied = false;
          for (const candidate of [
            ...collectMcpVideoPaths(result.structuredContent),
            ...collectMcpTextPaths(result.text),
          ]) {
            if (!isNonEmptyLocalFile(candidate)) continue;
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
        }

        return {
          providerId: provider.id,
          status: "succeeded",
          outputPath: input.outputPath,
          logs: result.text || undefined,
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

  return registry;
}

export const defaultVideoGenProviderRegistry = createDefaultVideoGenProviderRegistry();
