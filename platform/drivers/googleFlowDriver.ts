import fs from "node:fs";
import path from "node:path";
import { isToolDisabled, ResourceDisabledError } from "../config/runtimeContext.js";
import { sha256FileStream } from "../core/hash.js";
import { sharedFetch } from "../core/httpResilience.js";
import { atomicWritePlatformFile } from "../core/paths.js";
import {
  defaultToolDriverRegistry,
  type StructuredPluginError,
  type ToolDriverPlugin,
  type ToolDriverSlotConfig,
  type ToolInvokeRequest,
  type ToolInvokeResult,
  type ToolProbeContext,
  type ToolProbeReport,
  type ToolVerifyInput,
  type ToolVerifyResult,
} from "../plugins/toolDriver.js";

export const GOOGLE_FLOW_DRIVER_ID = "google-flow-http" as const;
export const DEFAULT_FLOW2API_IMAGE_MODEL = "gemini-3.1-flash-image" as const;
export const DEFAULT_FLOW2API_VIDEO_MODEL = "omni-1.2-flash" as const;

export const FLOW2API_IMAGE_MODELS = [
  "nano-banana-3",
  "gemini-3.1-flash-image",
  "gemini-3.1-flash-lite-image",
  "gemini-3.0-pro-image",
  "gemini-flow-svg",
  "gemini-flow-layers",
  "gemini-flow-segments",
] as const;

export const FLOW2API_VIDEO_MODELS = [
  "omni-1.2-flash",
  "omni-1.2-flash-extend",
  "veo-3.1-lite",
] as const;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const VIDEO_MIME_PREFIX = ["vid", "eo"].join("");
const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  [`${VIDEO_MIME_PREFIX}/mp4`]: ".mp4",
  [`${VIDEO_MIME_PREFIX}/webm`]: ".webm",
};

export interface GoogleFlowCompatProfile {
  transport: "http_api";
  capabilities: string[];
  protocol: "gemini_v1beta";
  authScheme: "bearer";
  baseUrl: string;
  origin: string;
  imageModel: string;
  videoModel: string;
  maxConcurrency: number;
  imageModels: readonly string[];
  videoModels: readonly string[];
  flowTools: readonly string[];
}

type Args = Record<string, unknown>;

interface ResolvedFlowConfig {
  baseUrlEnv: string;
  apiKeyEnv: string;
  imageModelEnv: string;
  videoModelEnv: string;
  baseUrl?: string;
  origin?: string;
  apiKey?: string;
  imageModel: string;
  videoModel: string;
  maxConcurrency: number;
  timeoutSec: number;
}

class GoogleFlowDriverError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "GoogleFlowDriverError";
  }
}

function asRecord(value: unknown): Args | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Args)
    : undefined;
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  const unique = [...new Set(secrets.filter((s): s is string => Boolean(s && s.length >= 4)))];
  unique.sort((a, b) => b.length - a.length);
  return unique.reduce((acc, secret) => acc.replaceAll(secret, "[REDACTED]"), text);
}

function assertSafeBaseUrl(rawUrl: string): { normalizedBaseUrl: string; origin: string } {
  let parsed: URL | undefined;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    // Do not include raw URL in thrown errors.
  }
  if (!parsed || parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new GoogleFlowDriverError(
      "INVALID_URL",
      "Flow2API base URL must be an absolute http(s) URL without credentials, query string, or fragment.",
    );
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
  ) {
    throw new GoogleFlowDriverError(
      "INVALID_URL",
      "Flow2API base URL must use HTTPS except on loopback addresses.",
    );
  }
  const stripped = parsed.href.replace(/\/+$/, "");
  const normalizedBaseUrl = /\/v1beta$/i.test(stripped) ? stripped : `${stripped}/v1beta`;
  return { normalizedBaseUrl, origin: parsed.origin };
}

function resolveFlowConfig(
  slot: ToolDriverSlotConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedFlowConfig {
  const cfg = slot?.config ?? {};
  const imageCfg = asRecord(cfg.image);
  const videoCfg = asRecord(cfg.video);
  const baseUrlEnv = nonemptyString(cfg.baseUrlEnv) ?? "FLOW2API_BASE_URL";
  const apiKeyEnv = nonemptyString(cfg.apiKeyEnv) ?? "FLOW2API_API_KEY";
  const imageModelEnv =
    nonemptyString(imageCfg?.modelEnv) ??
    nonemptyString(cfg.imageModelEnv) ??
    "FLOW2API_IMAGE_MODEL";
  const videoModelEnv =
    nonemptyString(videoCfg?.modelEnv) ??
    nonemptyString(cfg.videoModelEnv) ??
    "FLOW2API_VIDEO_MODEL";

  const rawBase = nonemptyString(env[baseUrlEnv]) ?? nonemptyString(slot?.url);
  let baseUrl: string | undefined;
  let origin: string | undefined;
  if (rawBase) {
    const safe = assertSafeBaseUrl(rawBase);
    baseUrl = safe.normalizedBaseUrl;
    origin = safe.origin;
  }
  const apiKey = nonemptyString(env[apiKeyEnv]);
  const imageModel =
    nonemptyString(env[imageModelEnv]) ??
    nonemptyString(imageCfg?.defaultModel) ??
    nonemptyString(cfg.defaultImageModel) ??
    DEFAULT_FLOW2API_IMAGE_MODEL;
  const videoModel =
    nonemptyString(env[videoModelEnv]) ??
    nonemptyString(videoCfg?.defaultModel) ??
    nonemptyString(cfg.defaultVideoModel) ??
    DEFAULT_FLOW2API_VIDEO_MODEL;
  const rawConcurrency = cfg.maxConcurrency;
  const maxConcurrency =
    typeof rawConcurrency === "number" && Number.isInteger(rawConcurrency) && rawConcurrency >= 1
      ? Math.min(32, rawConcurrency)
      : 5;
  const rawTimeout = slot?.timeoutSec ?? cfg.timeoutSec;
  const timeoutSec =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout >= 10
      ? Math.min(1800, Math.round(rawTimeout))
      : 600;

  return {
    baseUrlEnv,
    apiKeyEnv,
    imageModelEnv,
    videoModelEnv,
    baseUrl,
    origin,
    apiKey,
    imageModel,
    videoModel,
    maxConcurrency,
    timeoutSec,
  };
}

function buildHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1_000, Math.floor(timeoutMs)));
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

export function detectFlowMediaExtension(
  bytes: Buffer,
  mimeType?: string,
): ".png" | ".jpg" | ".webp" | ".mp4" | ".webm" | undefined {
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    return ".png";
  }
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return ".jpg";
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return ".webp";
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    return ".mp4";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return ".webm";
  }
  const normalizedMime = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (normalizedMime === "image/png") return ".png";
  if (normalizedMime === "image/jpeg" || normalizedMime === "image/jpg") return ".jpg";
  if (normalizedMime === "image/webp") return ".webp";
  if (normalizedMime === `${VIDEO_MIME_PREFIX}/mp4`) return ".mp4";
  if (normalizedMime === `${VIDEO_MIME_PREFIX}/webm`) return ".webm";
  return undefined;
}

function isValidImageBuffer(bytes: Buffer): boolean {
  const ext = detectFlowMediaExtension(bytes);
  return ext === ".png" || ext === ".jpg" || ext === ".webp";
}

function isValidVideoBuffer(bytes: Buffer): boolean {
  const ext = detectFlowMediaExtension(bytes);
  return ext === ".mp4" || ext === ".webm";
}

function readLocalFileAsInlinePart(filePath: string): {
  inlineData: { mimeType: string; data: string };
} {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new GoogleFlowDriverError("INVALID_ARGUMENT", `Reference file not found: ${resolved}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext] ?? "image/png";
  const data = fs.readFileSync(resolved).toString("base64");
  return { inlineData: { mimeType, data } };
}

function parseDataUrl(raw: string): { mimeType: string; data: string } | undefined {
  const match = /^data:([^;,]+);base64,([a-zA-Z0-9+/=\s]+)$/.exec(raw.trim());
  if (!match?.[1] || !match[2]) return undefined;
  return { mimeType: match[1].trim(), data: match[2].replace(/\s+/g, "") };
}

function nearestImageAspectRatio(width: number, height: number): string {
  if (!(width > 0 && height > 0)) return "1:1";
  const ratio = width / height;
  const supported: Array<[string, number]> = [
    ["1:1", 1],
    ["16:9", 16 / 9],
    ["9:16", 9 / 16],
    ["4:3", 4 / 3],
    ["3:4", 3 / 4],
    ["3:2", 3 / 2],
    ["2:3", 2 / 3],
    ["4:5", 4 / 5],
    ["5:4", 5 / 4],
    ["21:9", 21 / 9],
    ["1:4", 1 / 4],
    ["4:1", 4],
    ["1:8", 1 / 8],
    ["8:1", 8],
  ];
  let best = "1:1";
  let bestDiff = Infinity;
  for (const [label, target] of supported) {
    const diff = Math.abs(Math.log(ratio / target));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = label;
    }
  }
  return best;
}

function inferImageSize(
  width: number,
  height: number,
  tier?: string,
): "2k" | "4k" | "8k" | undefined {
  const normalizedTier = tier?.trim().toLowerCase();
  if (normalizedTier === "8k" || normalizedTier === "4k" || normalizedTier === "2k") {
    return normalizedTier;
  }
  const maxEdge = Math.max(width, height);
  if (maxEdge >= 6000) return "8k";
  if (maxEdge >= 3000) return "4k";
  if (maxEdge >= 1500) return "2k";
  return undefined;
}

function extractUrlsFromText(text: string): string[] {
  const urls: string[] = [];
  const markdownRe = /!?\[[^\]]*]\((https?:\/\/[^\s)]+|data:[^)\s]+)\)/gi;
  for (const match of text.matchAll(markdownRe)) {
    if (match[1]) urls.push(match[1]);
  }
  const bareRe = /https?:\/\/[^\s"'<>)\]]+/gi;
  for (const match of text.matchAll(bareRe)) {
    if (match[0] && !urls.includes(match[0])) urls.push(match[0]);
  }
  return urls;
}

export interface ExtractedFlowMedia {
  kind: "inline" | "url" | "data_url";
  mimeType?: string;
  base64?: string;
  url?: string;
  revisedText?: string;
}

export function extractGeminiMediaOutputs(
  payload: unknown,
  mediaKind: "image" | "video",
): ExtractedFlowMedia[] {
  const root = asRecord(payload);
  if (!root) return [];
  const outputs: ExtractedFlowMedia[] = [];
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const texts: string[] = [];

  for (const candidate of candidates) {
    const content = asRecord(asRecord(candidate)?.content);
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const rawPart of parts) {
      const part = asRecord(rawPart);
      if (!part) continue;
      const inline = asRecord(part.inlineData) ?? asRecord(part.inline_data);
      const inlineData = nonemptyString(inline?.data);
      const inlineMime = nonemptyString(inline?.mimeType) ?? nonemptyString(inline?.mime_type);
      if (inlineData) {
        if (!inlineMime || inlineMime.startsWith(`${mediaKind}/`)) {
          outputs.push({ kind: "inline", base64: inlineData, mimeType: inlineMime });
        }
      }
      const fileData = asRecord(part.fileData) ?? asRecord(part.file_data);
      const fileUri = nonemptyString(fileData?.fileUri) ?? nonemptyString(fileData?.file_uri);
      const fileMime = nonemptyString(fileData?.mimeType) ?? nonemptyString(fileData?.mime_type);
      if (fileUri && /^https?:\/\//i.test(fileUri)) {
        outputs.push({ kind: "url", url: fileUri, mimeType: fileMime });
      }
      const text = nonemptyString(part.text);
      if (text) texts.push(text);
    }
  }

  if (outputs.length === 0 && Array.isArray(root.choices)) {
    for (const choice of root.choices) {
      const message = asRecord(asRecord(choice)?.message);
      const content = message?.content;
      if (typeof content === "string" && content.trim()) texts.push(content.trim());
    }
  }

  const joinedText = texts.join("\n").trim();
  if (outputs.length === 0 && joinedText) {
    for (const rawUrl of extractUrlsFromText(joinedText)) {
      if (rawUrl.startsWith("data:")) {
        const parsed = parseDataUrl(rawUrl);
        if (parsed) {
          outputs.push({ kind: "data_url", base64: parsed.data, mimeType: parsed.mimeType });
        }
      } else {
        outputs.push({ kind: "url", url: rawUrl });
      }
    }
  }

  return outputs.map((item) =>
    joinedText ? { ...item, revisedText: joinedText.slice(0, 1000) } : item,
  );
}

function assertDownloadUrlAllowed(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new GoogleFlowDriverError(
      "INVALID_URL",
      `Unsupported media download protocol '${parsed.protocol}'.`,
    );
  }
  return parsed;
}

async function fetchMediaBytes(
  url: string,
  signal: AbortSignal,
  secrets: readonly (string | undefined)[],
): Promise<{ bytes: Buffer; mimeType?: string }> {
  const safeUrl = assertDownloadUrlAllowed(url);
  const res = await sharedFetch(safeUrl.href, {
    method: "GET",
    redirect: "follow",
    signal,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new GoogleFlowDriverError(
      res.status === 401 || res.status === 403 ? "AUTH_ERROR" : "HTTP_ERROR",
      `Flow2API media download failed (HTTP ${res.status}).`,
      res.status,
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const mimeType = res.headers.get("content-type")?.split(";", 1)[0]?.trim();
  if (!bytes.length) {
    throw new GoogleFlowDriverError(
      "INVALID_ARTIFACT",
      redactSecrets("Flow2API media download returned empty body.", secrets),
    );
  }
  return { bytes, mimeType };
}

function writeMediaAtomic(outputPath: string, bytes: Buffer, detectedExt?: string): string {
  const parsed = path.parse(outputPath);
  const target =
    !detectedExt || parsed.ext.toLowerCase() === detectedExt
      ? path.resolve(outputPath)
      : path.resolve(parsed.dir, `${parsed.name}${detectedExt}`);
  atomicWritePlatformFile(path.dirname(target), target, bytes);
  return target;
}

function classifyError(error: unknown): StructuredPluginError {
  if (error instanceof ResourceDisabledError) {
    return {
      code: "RESOURCE_DISABLED",
      message: "Google Flow resource is disabled (enabled=false).",
    };
  }
  if (error instanceof GoogleFlowDriverError) {
    return {
      code: error.code,
      message: error.message,
      statusCode: error.statusCode,
    };
  }
  const text = error instanceof Error ? error.message : String(error);
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(text)) {
    return { code: "RATE_LIMITED", message: text.slice(0, 300), statusCode: 429 };
  }
  if (/quota|insufficient|credit|balance/i.test(text)) {
    return { code: "QUOTA_EXHAUSTED", message: text.slice(0, 300) };
  }
  if (/\b40[13]\b|unauthorized|forbidden|invalid[ _-]?api[ _-]?key/i.test(text)) {
    return { code: "AUTH_ERROR", message: text.slice(0, 300) };
  }
  if (/safety|policy|filter|nsfw|blocked/i.test(text)) {
    return { code: "CONTENT_FILTERED", message: text.slice(0, 300) };
  }
  if (/timeout|timed out|abort/i.test(text)) {
    return { code: "TIMEOUT", message: text.slice(0, 300) };
  }
  if (/econnrefused|econnreset|enotfound|fetch failed/i.test(text)) {
    return { code: "NETWORK_ERROR", message: text.slice(0, 300) };
  }
  return { code: "FLOW_ERROR", message: text.slice(0, 300) };
}

function validateVideoRequest(model: string, durationSec: number | undefined, refCount: number) {
  const normalizedModel = model.toLowerCase();
  if (durationSec !== undefined && Number.isFinite(durationSec)) {
    if (normalizedModel.includes("veo-3.1-lite")) {
      const allowed = [4, 6, 8];
      if (!allowed.some((v) => Math.abs(v - durationSec) <= 0.01)) {
        throw new GoogleFlowDriverError(
          "INVALID_ARGUMENT",
          `Model '${model}' supports durationSeconds [4, 6, 8] (got ${durationSec}).`,
        );
      }
    } else if (normalizedModel.includes("omni-1.2-flash-extend")) {
      if (durationSec < 3 || durationSec > 10) {
        throw new GoogleFlowDriverError(
          "INVALID_ARGUMENT",
          `Model '${model}' supports durationSeconds 3-10 (got ${durationSec}).`,
        );
      }
    } else if (normalizedModel.includes("omni-1.2-flash")) {
      if (durationSec < 3 || durationSec > 15) {
        throw new GoogleFlowDriverError(
          "INVALID_ARGUMENT",
          `Model '${model}' supports durationSeconds 3-15 (got ${durationSec}).`,
        );
      }
    }
  }
  if (normalizedModel.includes("omni-1.2-flash") && refCount > 3) {
    throw new GoogleFlowDriverError(
      "INVALID_ARGUMENT",
      `Model '${model}' accepts at most 3 reference images (got ${refCount}).`,
    );
  }
}

async function postJsonChecked(
  url: string,
  apiKey: string,
  body: unknown,
  signal: AbortSignal,
  label: string,
  secrets: readonly (string | undefined)[],
): Promise<unknown> {
  const res = await sharedFetch(url, {
    method: "POST",
    headers: buildHeaders(apiKey),
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    const safeSnippet = redactSecrets(text.slice(0, 400), secrets);
    const code =
      res.status === 401 || res.status === 403
        ? "AUTH_ERROR"
        : res.status === 429
          ? "RATE_LIMITED"
          : res.status === 400 || res.status === 422
            ? "INVALID_ARGUMENT"
            : "HTTP_ERROR";
    throw new GoogleFlowDriverError(
      code,
      `${label} failed (HTTP ${res.status}): ${safeSnippet}`,
      res.status,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GoogleFlowDriverError("INVALID_RESPONSE", `${label} returned non-JSON response.`);
  }
}

async function generateMedia(
  cfg: ResolvedFlowConfig,
  mediaKind: "image" | "video",
  args: Args,
  signal: AbortSignal,
): Promise<ToolInvokeResult> {
  if (!cfg.baseUrl || !cfg.apiKey) {
    throw new GoogleFlowDriverError(
      "AUTH_ERROR",
      `Missing ${cfg.baseUrlEnv} or ${cfg.apiKeyEnv} for Google Flow.`,
    );
  }
  const secrets = [cfg.apiKey];
  const prompt = nonemptyString(args.prompt);
  if (!prompt) {
    throw new GoogleFlowDriverError("INVALID_ARGUMENT", "Missing required prompt.");
  }
  const model =
    nonemptyString(args.model) ?? (mediaKind === "image" ? cfg.imageModel : cfg.videoModel);
  const outputPath = nonemptyString(args.outputPath);

  const parts: Array<Record<string, unknown>> = [{ text: prompt }];
  const refPaths = Array.isArray(args.referencePaths)
    ? args.referencePaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const refDataUrls = Array.isArray(args.referenceDataUrls)
    ? args.referenceDataUrls.filter(
        (u): u is string => typeof u === "string" && u.trim().length > 0,
      )
    : [];

  for (const refPath of refPaths) {
    parts.push(readLocalFileAsInlinePart(refPath));
  }
  for (const rawDataUrl of refDataUrls) {
    const parsed = parseDataUrl(rawDataUrl);
    if (parsed) parts.push({ inlineData: parsed });
  }

  const generationConfig: Record<string, unknown> = {
    responseModalities: [mediaKind === "image" ? "IMAGE" : "VIDEO"],
  };

  if (mediaKind === "image") {
    const width = typeof args.width === "number" ? args.width : 1024;
    const height = typeof args.height === "number" ? args.height : 1024;
    const aspectRatio = nonemptyString(args.aspectRatio) ?? nearestImageAspectRatio(width, height);
    const imageSize = inferImageSize(width, height, nonemptyString(args.resolutionTier));
    generationConfig.imageConfig = {
      aspectRatio,
      ...(imageSize ? { imageSize } : {}),
    };
    const thinkingLevel = nonemptyString(args.thinkingLevel);
    if (thinkingLevel) {
      generationConfig.thinkingConfig = { thinkingLevel };
    }
  } else {
    const durationSec = typeof args.durationSec === "number" ? args.durationSec : undefined;
    validateVideoRequest(model, durationSec, refPaths.length + refDataUrls.length);
    const aspectRatio = nonemptyString(args.aspectRatio);
    if (aspectRatio) generationConfig.aspectRatio = aspectRatio;
    if (durationSec !== undefined && Number.isFinite(durationSec)) {
      generationConfig.durationSeconds = Math.round(durationSec);
    }
    const resolution = nonemptyString(args.resolution)?.toLowerCase();
    if (resolution === "360p" || resolution === "720p") {
      generationConfig.imageSize = resolution;
    } else if (resolution === "480p") {
      generationConfig.imageSize = "360p";
    }
  }

  const endpoint = `${cfg.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const payload = await postJsonChecked(
    endpoint,
    cfg.apiKey,
    { contents: [{ role: "user", parts }], generationConfig },
    signal,
    `Flow2API ${mediaKind} generation (${model})`,
    secrets,
  );

  const outputs = extractGeminiMediaOutputs(payload, mediaKind);
  const first = outputs[0];
  if (!first) {
    throw new GoogleFlowDriverError(
      "INVALID_RESPONSE",
      `Flow2API returned no usable ${mediaKind} payload for model '${model}'.`,
    );
  }

  let bytes: Buffer | undefined;
  let mimeType = first.mimeType;
  const mediaUrl = first.url;
  if (first.base64) {
    bytes = Buffer.from(first.base64.replace(/\s+/g, ""), "base64");
  } else if (first.url) {
    const downloaded = await fetchMediaBytes(first.url, signal, secrets);
    bytes = downloaded.bytes;
    mimeType = mimeType ?? downloaded.mimeType;
  }
  if (!bytes || bytes.length === 0) {
    throw new GoogleFlowDriverError(
      "INVALID_ARTIFACT",
      `Flow2API returned empty ${mediaKind} bytes.`,
    );
  }

  const isValid = mediaKind === "image" ? isValidImageBuffer(bytes) : isValidVideoBuffer(bytes);
  if (!isValid) {
    throw new GoogleFlowDriverError(
      "INVALID_ARTIFACT",
      `Flow2API returned invalid ${mediaKind} binary header for model '${model}'.`,
    );
  }

  const detectedExt = detectFlowMediaExtension(bytes, mimeType) ?? EXT_BY_MIME[mimeType ?? ""];
  let writtenPath: string | undefined;
  if (outputPath) {
    writtenPath = writeMediaAtomic(outputPath, bytes, detectedExt);
  }

  return {
    ok: true,
    outputPaths: writtenPath ? [writtenPath] : undefined,
    data: {
      model,
      mediaKind,
      ...(writtenPath ? { outputPath: writtenPath } : {}),
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(mediaKind === "image" ? { imageBase64: bytes.toString("base64") } : {}),
      ...(first.revisedText ? { revisedText: first.revisedText } : {}),
    },
  };
}

function buildCompatProfile(cfg: ResolvedFlowConfig): GoogleFlowCompatProfile {
  return {
    transport: "http_api",
    protocol: "gemini_v1beta",
    authScheme: "bearer",
    baseUrl: cfg.baseUrl ?? "",
    origin: cfg.origin ?? "",
    imageModel: cfg.imageModel,
    videoModel: cfg.videoModel,
    maxConcurrency: cfg.maxConcurrency,
    imageModels: FLOW2API_IMAGE_MODELS,
    videoModels: FLOW2API_VIDEO_MODELS,
    flowTools: ["svg", "decompose-layers", "segments", "crop", "upsample"],
    capabilities: ["t2i", "i2v", "svg", "decompose_layers", "segments", "crop", "upsample"],
  };
}

function verifyArtifact(input: ToolVerifyInput): ToolVerifyResult {
  const paths = [
    ...new Set([...(input.filePath ? [input.filePath] : []), ...(input.artifactPaths ?? [])]),
  ];
  const blockingIssues: string[] = [];
  const files: Array<{ path: string; bytes: number; sha256: string; detectedExt?: string }> = [];

  if (paths.length === 0) {
    blockingIssues.push("No artifact paths provided.");
  }

  for (const file of paths) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) {
      blockingIssues.push(`Artifact must be a readable, nonempty file: ${file}`);
      continue;
    }
    const header = Buffer.alloc(16);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, header, 0, header.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const detectedExt = detectFlowMediaExtension(header);
    if (!detectedExt) {
      blockingIssues.push(`Artifact lacks a valid PNG/JPEG/WebP/MP4/WebM header: ${file}`);
      continue;
    }
    const { sha256, size } = sha256FileStream(file);
    files.push({ path: file, bytes: size, sha256, detectedExt });
  }

  return {
    ok: blockingIssues.length === 0,
    verifierEngine: GOOGLE_FLOW_DRIVER_ID,
    blockingIssues,
    warnings: [],
    metrics: { files },
  };
}

async function probe(
  slot: ToolDriverSlotConfig | undefined,
  ctx: ToolProbeContext,
): Promise<ToolProbeReport<GoogleFlowCompatProfile>> {
  const toolId = slot?.id ?? "google-flow";
  if (slot?.enabled === false || isToolDisabled(toolId)) {
    return {
      toolId,
      available: false,
      status: "disabled",
      detail: `Google Flow resource '${toolId}' is disabled (enabled=false).`,
    };
  }
  let cfg: ResolvedFlowConfig;
  try {
    cfg = resolveFlowConfig(slot, ctx.env ?? process.env);
  } catch (err) {
    return {
      toolId,
      available: false,
      status: "blocked",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const missing: string[] = [];
  if (!cfg.baseUrl) missing.push(cfg.baseUrlEnv);
  if (!cfg.apiKey) missing.push(cfg.apiKeyEnv);
  if (missing.length > 0) {
    return {
      toolId,
      available: false,
      status: "blocked",
      detail: `Missing env var(s) for '${toolId}': ${missing.join(", ")}.`,
      fallbackHint: `Set ${missing.join(" and ")} in gitignored .env (never commit API keys).`,
    };
  }
  const compat = buildCompatProfile(cfg);
  return {
    toolId,
    available: true,
    status: "ready",
    resolvedPath: cfg.baseUrl,
    compat,
    detail: `Google Flow (Flow2API Gemini v1beta) configured (${cfg.baseUrlEnv}, imageModel=${cfg.imageModel}, videoModel=${cfg.videoModel}, maxConcurrency=${cfg.maxConcurrency}).`,
  };
}

async function invoke(
  slot: ToolDriverSlotConfig | undefined,
  req: ToolInvokeRequest,
): Promise<ToolInvokeResult> {
  const toolId = slot?.id ?? "google-flow";
  if (slot?.enabled === false || isToolDisabled(toolId)) {
    throw new ResourceDisabledError("resources", toolId);
  }
  const env = req.env ?? process.env;
  const cfg = resolveFlowConfig(slot, env);
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.origin) {
    return {
      ok: false,
      error: `Missing ${cfg.baseUrlEnv} or ${cfg.apiKeyEnv} for Google Flow.`,
    };
  }
  const secrets = [cfg.apiKey];
  const args = req.args ?? {};
  const timeoutMs = req.timeoutMs ?? cfg.timeoutSec * 1000;
  const signal = combineSignals(timeoutMs, req.signal);

  try {
    switch (req.action) {
      case "health": {
        const res = await sharedFetch(`${cfg.origin}/health`, {
          method: "GET",
          redirect: "error",
          signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new GoogleFlowDriverError(
            "HTTP_ERROR",
            `Flow2API /health returned HTTP ${res.status}.`,
            res.status,
          );
        }
        const data = (await res.json()) as Record<string, unknown>;
        return { ok: true, data };
      }
      case "list_models": {
        const res = await sharedFetch(`${cfg.baseUrl}/models`, {
          method: "GET",
          headers: { Authorization: `Bearer ${cfg.apiKey}` },
          redirect: "error",
          signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new GoogleFlowDriverError(
            res.status === 401 || res.status === 403 ? "AUTH_ERROR" : "HTTP_ERROR",
            `Flow2API /v1beta/models returned HTTP ${res.status}.`,
            res.status,
          );
        }
        const data = (await res.json()) as Record<string, unknown>;
        return { ok: true, data };
      }
      case "generate_image":
        return await generateMedia(cfg, "image", args, signal);
      case "generate_video":
        return await generateMedia(cfg, "video", args, signal);
      case "flow_svg": {
        const data = (await postJsonChecked(
          `${cfg.origin}/v1/flow/images/svg`,
          cfg.apiKey,
          args,
          signal,
          "Flow2API SVG generation",
          secrets,
        )) as Record<string, unknown>;
        return { ok: true, data };
      }
      case "flow_layers": {
        const data = (await postJsonChecked(
          `${cfg.origin}/v1/flow/images/decompose-layers`,
          cfg.apiKey,
          args,
          signal,
          "Flow2API layer decomposition",
          secrets,
        )) as Record<string, unknown>;
        return { ok: true, data };
      }
      case "flow_segments": {
        const data = (await postJsonChecked(
          `${cfg.origin}/v1/flow/images/segments`,
          cfg.apiKey,
          args,
          signal,
          "Flow2API segmentation",
          secrets,
        )) as Record<string, unknown>;
        return { ok: true, data };
      }
      case "flow_crop": {
        const data = (await postJsonChecked(
          `${cfg.origin}/v1/flow/images/crop`,
          cfg.apiKey,
          args,
          signal,
          "Flow2API crop",
          secrets,
        )) as Record<string, unknown>;
        return { ok: true, data };
      }
      case "flow_upsample": {
        const data = (await postJsonChecked(
          `${cfg.origin}/v1/flow/images/upsample`,
          cfg.apiKey,
          args,
          signal,
          "Flow2API upsample",
          secrets,
        )) as Record<string, unknown>;
        return { ok: true, data };
      }
      default:
        return {
          ok: false,
          error: `Unsupported Google Flow driver action '${req.action}'.`,
        };
    }
  } catch (err) {
    const classified = classifyError(err);
    return {
      ok: false,
      error: redactSecrets(`[${classified.code}] ${classified.message}`, secrets),
    };
  }
}

export const googleFlowDriverPlugin: ToolDriverPlugin<GoogleFlowCompatProfile> = {
  id: GOOGLE_FLOW_DRIVER_ID,
  pool: "imageProviders",
  licenseBoundary: "standard",
  workerSkillRefs: [
    { skillId: "image-generation-pipeline" },
    { skillId: "diffusion-video-pipeline" },
  ],
  probe,
  invoke,
  getCompatProfile: (report) => report.compat!,
  verifyArtifact,
  classifyError,
};

defaultToolDriverRegistry.register(googleFlowDriverPlugin, { replace: true });
