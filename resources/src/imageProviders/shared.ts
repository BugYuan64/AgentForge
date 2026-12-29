import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { resolveCommandOnPath } from "../../../platform/config/envCheck.js";
import { normalizeApiBaseUrl } from "../../../platform/config/envLoader.js";
import {
  type DiffusionProviderPlugin,
  type ImageGenerationStage,
  type ImageQuality,
  type ImageResolutionTier,
  REFERENCE_PROTOCOL_VERSION,
} from "../../../platform/contracts/pluginRegistry.js";
import {
  buildSafeSpawnInvocation,
  sanitizeWorkerEnv,
} from "../../../platform/core/processUtils.js";
import { callCompanionMcpTool } from "../../../platform/mcp/companionClient.js";
import { probeImageDimensions } from "../../../platform/media-utils/imageMetrics.js";
import type {
  AppliedImageReferenceRecord,
  DroppedImageReferenceRecord,
  ImageReferenceEntryLike,
} from "./codexImage.js";
import { resolveImageRequestResolution } from "./resolution.js";

export const IMAGE_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
} as const;

export const ImageProtocolResponseSchema = z.object({
  ok: z.boolean(),
  outputPath: z.string().min(1).optional(),
  imageBase64: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  seed: z.number().int().optional(),
  revisedPrompt: z.string().optional(),
  error: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type SharedImageProtocolResponse = z.infer<typeof ImageProtocolResponseSchema>;

export interface ReferenceCapacityInput {
  id: string;
  supportsReferenceImages?: boolean;
  referenceMode?: string;
  maxReferenceImages?: number;
}

export interface ReferenceCapacityResult {
  ok: boolean;
  maxAllowed: number;
  receivedCount: number;
  droppedCount: number;
  reason?: string;
}

export function evaluateReferenceCapacity(
  provider: ReferenceCapacityInput,
  referenceCount: number,
): ReferenceCapacityResult {
  if (referenceCount > 0 && provider.supportsReferenceImages === false) {
    return {
      ok: false,
      maxAllowed: 0,
      receivedCount: referenceCount,
      droppedCount: referenceCount,
      reason: `Provider '${provider.id}' does not support reference images.`,
    };
  }

  let maxAllowed = referenceCount;
  if (provider.referenceMode === "single_edit") {
    maxAllowed = 1;
  } else if (typeof provider.maxReferenceImages === "number") {
    maxAllowed = provider.maxReferenceImages;
  }

  const droppedCount = Math.max(0, referenceCount - maxAllowed);
  return {
    ok: droppedCount === 0,
    maxAllowed,
    receivedCount: referenceCount,
    droppedCount,
    ...(droppedCount > 0
      ? { reason: `Provider '${provider.id}' supports at most ${maxAllowed} reference image(s).` }
      : {}),
  };
}

export function assertReferenceCapacity(
  provider: ReferenceCapacityInput,
  referenceCount: number,
  options?: { allowDropExcessRefs?: boolean; allowFallback?: boolean },
): ReferenceCapacityResult {
  const result = evaluateReferenceCapacity(provider, referenceCount);
  if (!result.ok && !options?.allowDropExcessRefs && !options?.allowFallback) {
    throw new Error(
      `${result.reason} Received ${result.receivedCount}. Pass allowDropExcessRefs=true to drop excess references or allowFallback=true to permit fallback.`,
    );
  }
  return result;
}

export function evaluateMcpTemplateRefBinding(
  template: Record<string, unknown> | undefined,
  totalRefs: number,
): { appliedCount: number; droppedCount: number; reason?: string } {
  const serialized = JSON.stringify(template) ?? "";
  if (serialized.includes("{{referencePaths}}") || serialized.includes("{{referenceImages}}")) {
    return { appliedCount: totalRefs, droppedCount: 0 };
  }
  if (serialized.includes("{{primaryReferencePath}}")) {
    const droppedCount = Math.max(0, totalRefs - 1);
    return {
      appliedCount: Math.min(1, totalRefs),
      droppedCount,
      ...(droppedCount > 0
        ? { reason: "MCP args template binds only {{primaryReferencePath}}." }
        : {}),
    };
  }
  return {
    appliedCount: 0,
    droppedCount: totalRefs,
    ...(totalRefs > 0 ? { reason: "MCP args template has no reference image binding." } : {}),
  };
}

export function resolveImageProviderBinary(command: string | undefined): string | undefined {
  const trimmed = command?.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) {
    return fs.statSync(trimmed, { throwIfNoEntry: false })?.isFile() ? trimmed : undefined;
  }
  return resolveCommandOnPath(trimmed);
}

export function resolveImageProviderEnvCredentials(
  provider: DiffusionProviderPlugin,
  env: NodeJS.ProcessEnv = process.env,
) {
  const baseUrl = provider.baseUrlEnv ? env[provider.baseUrlEnv]?.trim() : undefined;
  const apiKey = provider.apiKeyEnv ? env[provider.apiKeyEnv]?.trim() : undefined;
  const model =
    (provider.modelEnv ? env[provider.modelEnv]?.trim() : undefined) || provider.defaultModel;
  return { baseUrl, apiKey, model };
}

export function resolveDiffusionEnvCredentials(
  provider: DiffusionProviderPlugin,
  env: NodeJS.ProcessEnv = process.env,
): {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
} {
  const baseUrl =
    (provider.baseUrlEnv ? env[provider.baseUrlEnv]?.trim() : undefined) ||
    env.VIDEOCREATOR_DIFFUSION_BASE_URL?.trim() ||
    env.VIDEOCREATOR_API_BASE_URL?.trim() ||
    env.AGENTFORGE_DIFFUSION_BASE_URL?.trim() ||
    env.AGENTFORGE_API_BASE_URL?.trim() ||
    env.OPENAI_BASE_URL?.trim();
  const apiKey =
    (provider.apiKeyEnv ? env[provider.apiKeyEnv]?.trim() : undefined) ||
    env.VIDEOCREATOR_DIFFUSION_API_KEY?.trim() ||
    env.VIDEOCREATOR_API_KEY?.trim() ||
    env.AGENTFORGE_DIFFUSION_API_KEY?.trim() ||
    env.AGENTFORGE_API_KEY?.trim() ||
    env.OPENAI_API_KEY?.trim();
  const model =
    (provider.modelEnv ? env[provider.modelEnv]?.trim() : undefined) ||
    env.VIDEOCREATOR_DIFFUSION_MODEL?.trim() ||
    env.AGENTFORGE_DIFFUSION_MODEL?.trim() ||
    provider.defaultModel?.trim();
  return { baseUrl, apiKey, model };
}

export function detectImageExtension(
  data: Buffer,
  mimeType?: string,
): keyof typeof IMAGE_MIME_BY_EXT | undefined {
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

export function readImageHeaderBytes(filename: string): Buffer {
  const fd = fs.openSync(filename, "r");
  try {
    const header = Buffer.alloc(12);
    const size = fs.readSync(fd, header);
    return header.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

export function writeBase64ImageFile(
  outputPath: string,
  rawBase64: string,
  mimeType?: string,
): string {
  const dataUrl = rawBase64.match(/^data:([^;,]+);base64,/i);
  const encoded = rawBase64.slice(dataUrl?.[0].length ?? 0).replace(/\s/g, "");
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length) throw new Error("Provider returned empty base64 image data");
  const ext = detectImageExtension(bytes, mimeType ?? dataUrl?.[1]) ?? ".png";
  return writeImageBytes(outputPath, bytes, ext);
}

function writeImageBytes(outputPath: string, bytes: Buffer, ext: string | undefined): string {
  const parsed = path.parse(outputPath);
  const target =
    !ext || parsed.ext.toLowerCase() === ext
      ? outputPath
      : path.join(parsed.dir, `${parsed.name}${ext}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes, { flag: "wx" });
  return target;
}

export function verifyLocalImageFile(candidate: string): boolean {
  if (!candidate || candidate.includes("\0")) return false;
  if (!/\.(png|jpe?g|webp)$/i.test(candidate)) return false;
  if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return false;
  try {
    const dims = probeImageDimensions(candidate);
    return dims.width > 0 && dims.height > 0;
  } catch {
    return false;
  }
}

export function expandImageTemplate(value: unknown, vars: Record<string, unknown>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => expandImageTemplate(item, vars)).filter((x) => x !== undefined);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .map(([k, v]) => [k, expandImageTemplate(v, vars)])
        .filter(([, v]) => v !== undefined),
    );
  }
  if (typeof value !== "string") return value;
  const exact = /^{{(\w+)}}$/.exec(value)?.[1];
  if (exact && Object.hasOwn(vars, exact)) return vars[exact];
  return value.replace(/{{(\w+)}}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key] ?? "") : match,
  );
}

export function extractMcpImageOutputCandidates(
  value: unknown,
  depth = 0,
): Array<{ file?: string; base64?: string; mimeType?: string }> {
  const results: Array<{ file?: string; base64?: string; mimeType?: string }> = [];
  if (depth > 5) return results;
  if (typeof value === "string") {
    const dataUrl = /data:(image\/[\w.+-]+);base64,([a-z\d+/=]+)/i.exec(value);
    if (dataUrl) {
      results.push({ base64: dataUrl[2], mimeType: dataUrl[1] });
    } else if (/^(?:iVBORw0KGgo|\/9j\/|UklGR)[a-z\d+/=]+$/i.test(value.trim())) {
      results.push({ base64: value.trim() });
    } else {
      const cleaned = value
        .trim()
        .replace(/^(?:output(?: path)?|image(?: path)?|saved to|file):\s+/i, "")
        .replace(/^["']|["']$/g, "");
      if (cleaned) results.push({ file: cleaned });
    }
    return results;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 8)) {
      results.push(...extractMcpImageOutputCandidates(item, depth + 1));
    }
    return results;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const key of ["imageBase64", "b64_json"]) {
      if (typeof rec[key] === "string" && rec[key]) results.push({ base64: rec[key] as string });
    }
    for (const key of [
      "outputPath",
      "output_path",
      "imagePath",
      "image_path",
      "path",
      "file",
      "images",
      "outputs",
      "files",
      "data",
    ]) {
      if (rec[key] !== undefined) {
        results.push(...extractMcpImageOutputCandidates(rec[key], depth + 1));
      }
    }
  }
  return results;
}

interface ImageHttpAttempt {
  attempt: number;
  status?: number;
  durationMs: number;
  error?: string;
}

async function fetchImageRequest(
  endpoint: string,
  request: RequestInit,
  errorPrefix: string,
  compatibilityBody?: string,
): Promise<Response> {
  const { signal } = request;
  const attempts: ImageHttpAttempt[] = [];
  const maxAttempts = 3;
  let gatewayRetries = 0;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(endpoint, request);
    } catch {
      signal?.throwIfAborted();
      const error = "request failed";
      attempts.push({ attempt, durationMs: Math.round(performance.now() - started), error });
      throw Object.assign(new Error(`${errorPrefix} (${error})`), { attempts });
    }
    if (response.ok) return response;

    const { status } = response;
    attempts.push({ attempt, status, durationMs: Math.round(performance.now() - started) });
    await response.body?.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    if (attempt < maxAttempts) {
      if (status === 400 && compatibilityBody !== undefined) {
        request = { ...request, body: compatibilityBody };
        compatibilityBody = undefined;
        continue;
      }
      if (status === 502 || status === 503 || status === 504) {
        // Threefold backoff with small, fixed offsets for deterministic timing.
        const delayMs = gatewayRetries++ === 0 ? 410 : 1180;
        try {
          await sleep(delayMs, undefined, { signal: signal ?? undefined });
        } finally {
          signal?.throwIfAborted();
        }
        continue;
      }
    }
    throw Object.assign(new Error(`${errorPrefix} (HTTP ${status})`), { attempts });
  }
}

export async function runOpenAiCompatibleImageGeneration(input: {
  provider: DiffusionProviderPlugin;
  prompt: string;
  width: number;
  height: number;
  stage?: ImageGenerationStage;
  resolutionTier?: ImageResolutionTier;
  quality?: ImageQuality;
  model?: string;
  sizeOverride?: string;
  outputPath: string;
  referenceImages?: readonly ImageReferenceEntryLike[];
  legacyReferencePath?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  model: string;
  imageBase64?: string;
  mimeType?: string;
  outputPath?: string;
  revisedPrompt?: string;
  appliedReferences: AppliedImageReferenceRecord[];
  droppedReferences: DroppedImageReferenceRecord[];
}> {
  const { provider } = input;
  const {
    baseUrl,
    apiKey,
    model: envModel,
  } = resolveImageProviderEnvCredentials(provider, input.env);
  const model = input.model ?? envModel;
  if (!baseUrl || !apiKey || !model) {
    throw new Error(`Set the diffusion base URL, API key and model for '${provider.id}'.`);
  }
  const timeoutSignal = AbortSignal.timeout(provider.timeoutSec * 1000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const { width, height, prompt } = input;
  const resolved = resolveImageRequestResolution(provider, {
    width,
    height,
    stage: input.stage,
    resolutionTier: input.resolutionTier,
    quality: input.quality,
    sizeOverride: input.sizeOverride,
  });
  const size = resolved.size;
  const base = normalizeApiBaseUrl(baseUrl.replace(/\/chat\/completions\/*$/i, ""));

  const suppliedReferences = input.referenceImages ?? [];
  const primaryIndex = Math.max(
    0,
    suppliedReferences.findIndex((entry) => entry.role === "edit_target"),
  );
  const primaryEntry = suppliedReferences[primaryIndex];
  const orderedCandidates: Array<{ path: string; entry?: ImageReferenceEntryLike }> = [
    ...(primaryEntry?.sourcePath ? [{ path: primaryEntry.sourcePath, entry: primaryEntry }] : []),
    ...suppliedReferences
      .filter((_, index) => index !== primaryIndex)
      .filter((entry) => Boolean(entry.sourcePath))
      .map((entry) => ({ path: entry.sourcePath!, entry })),
    ...(input.legacyReferencePath?.trim() ? [{ path: input.legacyReferencePath.trim() }] : []),
  ];
  const validCandidates = orderedCandidates.flatMap((candidate) => {
    if (candidate.path.includes("\0") || /^[\\/]{2}/.test(candidate.path)) return [];
    const resolvedPath = path.resolve(candidate.path);
    if (!fs.lstatSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) return [];
    const ext = detectImageExtension(readImageHeaderBytes(resolvedPath));
    return ext ? [{ ...candidate, resolvedPath, ext }] : [];
  });
  const primary = validCandidates[0];
  const appliedReferences: AppliedImageReferenceRecord[] = primary
    ? [
        {
          role: primary.entry?.role ?? "style_reference",
          resolvedPath: primary.resolvedPath,
          ...(primary.entry?.label ? { label: primary.entry.label } : {}),
          ...(primary.entry?.gridCell ? { gridCell: primary.entry.gridCell } : {}),
        },
      ]
    : [];
  const droppedReferences: DroppedImageReferenceRecord[] = validCandidates
    .slice(1)
    .map((candidate) => ({
      role: candidate.entry?.role ?? "style_reference",
      ...(candidate.entry?.label ? { label: candidate.entry.label } : {}),
      reason: "openai_compatible_image /images/edits accepts a single primary image",
    }));

  let response: Response;
  if (primary) {
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", prompt);
    form.append("size", size);
    const image = new Blob([new Uint8Array(fs.readFileSync(primary.resolvedPath))], {
      type: IMAGE_MIME_BY_EXT[primary.ext],
    });
    form.append("image", image, `${path.parse(primary.resolvedPath).name}${primary.ext}`);
    response = await fetchImageRequest(
      `${base}/images/edits`,
      {
        method: "POST",
        signal,
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      },
      "Image edit failed",
    );
  } else {
    const body = { model, prompt, n: 1, size };
    response = await fetchImageRequest(
      `${base}/images/generations`,
      {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ ...body, response_format: "b64_json" }),
      },
      "Image generation failed",
      JSON.stringify(body),
    );
  }
  const json = (await response.json()) as {
    data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
  };
  const image = json.data?.[0];
  let mimeType: string | undefined;
  let downloadedPath: string | undefined;
  if (!image?.b64_json) {
    if (!image?.url || !/^https?:\/\//i.test(image.url)) {
      throw new Error("Missing image b64_json or HTTP(S) URL");
    }
    const download = await fetch(image.url, { signal });
    if (!download.ok) throw new Error(`Image download failed (HTTP ${download.status})`);
    mimeType = download.headers.get("content-type") ?? undefined;
    const bytes = Buffer.from(await download.arrayBuffer());
    const ext = detectImageExtension(bytes, mimeType);
    downloadedPath = writeImageBytes(input.outputPath, bytes, ext);
  }
  return {
    model,
    imageBase64: image.b64_json || undefined,
    mimeType,
    outputPath: downloadedPath,
    revisedPrompt: image.revised_prompt,
    appliedReferences,
    droppedReferences,
  };
}

export async function runHttpProtocolImageGeneration(input: {
  provider: DiffusionProviderPlugin;
  payload: Record<string, unknown>;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<SharedImageProtocolResponse> {
  const { provider } = input;
  if (!provider.endpointUrl?.trim()) {
    throw new Error(`Missing endpointUrl for '${provider.id}'.`);
  }
  const timeoutSignal = AbortSignal.timeout(provider.timeoutSec * 1000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const env = input.env ?? process.env;
  const token = provider.apiKeyEnv ? env[provider.apiKeyEnv]?.trim() : undefined;
  const response = await fetchImageRequest(
    provider.endpointUrl,
    {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ protocol: REFERENCE_PROTOCOL_VERSION, ...input.payload }),
    },
    `HTTP provider '${provider.id}' failed`,
  );
  return ImageProtocolResponseSchema.parse(await response.json());
}

export async function runCliAgentImageGeneration(input: {
  provider: DiffusionProviderPlugin;
  payload: Record<string, unknown>;
}): Promise<SharedImageProtocolResponse> {
  const { provider } = input;
  const command = provider.command?.trim();
  if (!command) throw new Error(`Missing CLI command for '${provider.id}'.`);
  const serialized = JSON.stringify({ protocol: REFERENCE_PROTOCOL_VERSION, ...input.payload });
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
    child.stdin?.end(`${serialized}\n`);
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`CLI provider '${provider.id}' returned invalid JSON`);
  }
  return ImageProtocolResponseSchema.parse(parsed);
}

export async function runMcpToolImageGeneration(input: {
  provider: DiffusionProviderPlugin;
  mcpTransport: {
    id: string;
    pool: string;
    transport: "stdio" | "http";
    command?: string;
    args?: string[];
    url?: string;
    env?: Record<string, string>;
    passEnv?: string[];
  };
  templateVars: Record<string, unknown>;
  outputPath: string;
  model?: string;
  clientName?: string;
}): Promise<SharedImageProtocolResponse> {
  const { provider, mcpTransport, outputPath, model } = input;
  if (!provider.mcpToolName?.trim()) {
    throw new Error(`Missing mcpToolName for '${provider.id}'.`);
  }
  const toolArgs = expandImageTemplate(
    provider.mcpArgsTemplate ?? { prompt: "{{prompt}}" },
    input.templateVars,
  ) as Record<string, unknown>;
  const result = await callCompanionMcpTool(
    {
      id: mcpTransport.id,
      pool: mcpTransport.pool,
      enabled: true,
      transport: mcpTransport.transport,
      command: mcpTransport.command,
      args: mcpTransport.args ?? [],
      url: mcpTransport.url,
      env: mcpTransport.env,
      passEnv: mcpTransport.passEnv,
      timeoutSec: provider.timeoutSec,
    },
    provider.mcpToolName,
    toolArgs,
    { clientName: input.clientName ?? "agentforge-image-client", bypassEnableCheck: true },
  );
  const snippet = result.text.slice(0, 400) || "(no text returned)";
  const label = `MCP image tool '${mcpTransport.id}/${provider.mcpToolName}'`;
  if (result.isError) throw new Error(`${label} failed: ${snippet}`);

  if (verifyLocalImageFile(outputPath)) {
    return ImageProtocolResponseSchema.parse({ ok: true, outputPath, model });
  }
  const imageBlock = result.content.find(
    (block) => block.type === "image" && typeof block.data === "string",
  );
  if (imageBlock && typeof imageBlock.data === "string") {
    return ImageProtocolResponseSchema.parse({
      ok: true,
      imageBase64: imageBlock.data,
      mimeType: typeof imageBlock.mimeType === "string" ? imageBlock.mimeType : undefined,
      model,
    });
  }
  const textCandidates = result.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .flatMap((block) => {
      try {
        return extractMcpImageOutputCandidates(JSON.parse(block.text as string));
      } catch {
        return extractMcpImageOutputCandidates(block.text as string);
      }
    });
  for (const candidate of [
    ...extractMcpImageOutputCandidates(result.structuredContent),
    ...textCandidates,
  ]) {
    if (candidate.base64) {
      return ImageProtocolResponseSchema.parse({
        ok: true,
        imageBase64: candidate.base64,
        mimeType: candidate.mimeType,
        model,
      });
    }
    if (candidate.file && verifyLocalImageFile(candidate.file)) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.copyFileSync(candidate.file, outputPath, fs.constants.COPYFILE_EXCL);
      return ImageProtocolResponseSchema.parse({ ok: true, outputPath, model });
    }
  }
  throw new Error(`${label} returned no usable image. Response: ${snippet}`);
}
