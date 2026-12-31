import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  isComputeDisabled,
  isToolDisabled,
  ResourceDisabledError,
} from "../config/runtimeContext.js";
import { sha256FileStream } from "../core/hash.js";
import { sharedFetch } from "../core/httpResilience.js";
import {
  defaultToolDriverRegistry,
  type StructuredPluginError,
  type ToolDriverPlugin,
  type ToolDriverSlotConfig,
  type ToolInvokeRequest,
  type ToolInvokeResult,
  type ToolVerifyInput,
  type ToolVerifyResult,
} from "../plugins/toolDriver.js";

export const COLAB_COMPUTE_DRIVER_ID = "colab-http-compute" as const;
export const DEFAULT_COLAB_API_BASE_URL = "https://colaboratory.googleapis.com/v1beta" as const;

export interface ColabRuntimeSpecKey {
  variant: "VARIANT_CPU" | "VARIANT_GPU" | "VARIANT_TPU";
  accelerator: string;
  shape: "SHAPE_STANDARD" | "SHAPE_HIGHMEM";
}

export interface ColabComputeCompatProfile {
  transport: "http_api";
  capabilities: string[];
  apiBaseUrl: string;
  authScheme: "oauth_bearer";
  gpuType?: string;
  runtimeSpec?: string;
  runtimeSpecKey?: ColabRuntimeSpecKey;
  maxRuntimeSec: number;
  idleShutdownSec: number;
  supportsJupyterProxy: boolean;
  teardownGuaranteed: true;
}

type Args = Record<string, unknown>;
type ColabConfig = ColabComputeCompatProfile & {
  apiKeyEnv: string;
  execEndpointUrl?: string;
  rawRuntimeSpec?: unknown;
  rawShape?: unknown;
};
type Credentials = { url: string; token: string };

const CLEANUP_TIMEOUT_MS = 10_000;
const RUNTIME_POLL_ATTEMPTS = 30;
const RUNTIME_POLL_INTERVAL_MS = 2_000;
const LOG_LIMIT = 2_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

class ColabDriverError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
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

function requiredString(args: Args, key: string): string {
  const value = nonemptyString(args[key]);
  if (value === undefined)
    throw new ColabDriverError("INVALID_ARGUMENT", `Missing required argument ${key}.`);
  return value;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function resolveConfig(slot?: ToolDriverSlotConfig, env: NodeJS.ProcessEnv = {}): ColabConfig {
  const config = slot?.config;
  const baseUrlEnv = nonemptyString(config?.baseUrlEnv) ?? "COLAB_API_BASE_URL";
  const apiBaseUrl = env[baseUrlEnv]?.trim() || slot?.url?.trim() || DEFAULT_COLAB_API_BASE_URL;
  const gpuType = nonemptyString(config?.gpuType);
  const runtimeSpec = nonemptyString(config?.runtimeSpec);
  const runtimeSpecKey = tryResolveRuntimeSpecKey(
    config?.runtimeSpecKey ?? config?.runtimeSpec,
    gpuType,
    config?.shape,
  );
  return {
    transport: "http_api",
    capabilities: ["remote_gpu", "jupyter_exec", "file_transfer", "blender_render"],
    apiBaseUrl: apiBaseUrl.replace(/\/+$/, ""),
    authScheme: "oauth_bearer",
    apiKeyEnv: nonemptyString(config?.apiKeyEnv) ?? "COLAB_ACCESS_TOKEN",
    gpuType,
    runtimeSpec,
    runtimeSpecKey,
    rawRuntimeSpec: config?.runtimeSpecKey ?? config?.runtimeSpec,
    rawShape: config?.shape,
    maxRuntimeSec: clampInteger(config?.maxRuntimeSec, 3_600, 60, 14_400),
    idleShutdownSec: clampInteger(config?.idleShutdownSec, 300, 60, 3_600),
    execEndpointUrl: nonemptyString(config?.execEndpointUrl),
    supportsJupyterProxy: true,
    teardownGuaranteed: true,
  };
}

function compatProfile({
  apiKeyEnv: _apiKeyEnv,
  execEndpointUrl: _execUrl,
  rawRuntimeSpec: _rawSpec,
  rawShape: _rawShape,
  ...profile
}: ColabConfig) {
  return profile;
}

function assertSafeHttpBaseUrl(rawUrl: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(rawUrl);
  } catch {
    // The parser error can include the original URL.
  }
  if (!url || url.username || url.password || url.hash) {
    throw new ColabDriverError(
      "INVALID_URL",
      "Expected an absolute HTTP URL without credentials or a fragment.",
    );
  }
  if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    return url;
  }
  throw new ColabDriverError("INVALID_URL", "Colab connections require HTTPS except on loopback.");
}

function baseUrl(rawUrl: string): string {
  const url = assertSafeHttpBaseUrl(rawUrl);
  if (url.search)
    throw new ColabDriverError("INVALID_URL", "A base URL cannot contain a query string.");
  return url.href.replace(/\/+$/, "");
}

function redactSecret(text: string, secret: string | undefined): string {
  return secret ? text.replaceAll(secret, "[REDACTED]") : text;
}

function redact(text: string, secrets: readonly (string | undefined)[]): string {
  const values = secrets.filter((secret): secret is string => Boolean(secret));
  values.sort((first, second) => second.length - first.length);
  return values.reduce((current, secret) => redactSecret(current, secret), text);
}

function excerpt(text: string, secrets: readonly (string | undefined)[]): string {
  return redact(text, secrets).slice(0, LOG_LIMIT);
}

function keepLogTail(text: string, secrets: readonly (string | undefined)[]): string {
  const overlap = Math.max(0, ...secrets.map((secret) => secret?.length ?? 0));
  if (text.length <= LOG_LIMIT + overlap) return text;
  const cutoff = text.length - LOG_LIMIT - overlap;
  // Move the cut past any complete secret crossing it. The tail stays raw for the next chunk.
  let start = cutoff;
  for (const secret of secrets) {
    if (!secret) continue;
    let index = text.indexOf(secret, Math.max(0, cutoff - secret.length + 1));
    while (index >= 0 && index < start && index + secret.length > start) {
      start = index + secret.length;
      index = text.indexOf(secret, index + 1);
    }
  }
  return text.slice(start);
}

function classifyError(error: unknown): StructuredPluginError {
  if (error instanceof ResourceDisabledError) {
    return { code: "RESOURCE_DISABLED", message: "The Colab compute resource is disabled." };
  }
  if (error instanceof ColabDriverError) {
    return { code: error.code, message: error.message, statusCode: error.statusCode };
  }
  const fields = asRecord(error);
  const statusCode = fields?.statusCode ?? fields?.status;
  if (statusCode === 401 || statusCode === 403) {
    return { code: "AUTH_FAILED", message: "Colab rejected credentials.", statusCode };
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || fields?.code === "ETIMEDOUT") {
      return { code: "TIMEOUT", message: "Colab operation timed out." };
    }
    if (error.name === "AbortError")
      return { code: "ABORTED", message: "Colab operation was canceled." };
    if (
      error instanceof TypeError ||
      fields?.code === "ECONNREFUSED" ||
      fields?.code === "ECONNRESET" ||
      fields?.code === "ENOTFOUND"
    ) {
      return { code: "NETWORK_ERROR", message: "Colab HTTP request failed." };
    }
  }
  // Platform and transport exceptions can contain credential-bearing URLs or headers.
  return { code: "COLAB_COMPUTE_ERROR", message: "Colab compute operation failed." };
}

function buildAuthHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function proxyHeaders(token: string): Record<string, string> {
  return { "X-Colab-Runtime-Proxy-Token": token, "Content-Type": "application/json" };
}

async function fetchChecked(url: string, init: RequestInit, service: string): Promise<Response> {
  init.signal?.throwIfAborted();
  // Proxy auth uses a nonstandard header, so it must never be forwarded by a redirect.
  const response = await sharedFetch(url, { ...init, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const status = response.status;
    if (status === 401 || status === 403) {
      const credential = service === "Colab API" ? "OAuth credentials" : "credentials";
      throw new ColabDriverError(
        "AUTH_FAILED",
        `${service} rejected ${credential} (HTTP ${status}).`,
        status,
      );
    }
    throw new ColabDriverError("HTTP_ERROR", `${service} returned HTTP ${status}.`, status);
  }
  return response;
}

async function readJson(response: Response): Promise<unknown> {
  const raw = await response.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ColabDriverError("INVALID_RESPONSE", "Colab returned an invalid JSON response.");
  }
}

function requireObject(value: unknown): Args {
  const record = asRecord(value);
  if (!record) throw new ColabDriverError("INVALID_RESPONSE", "Expected a JSON object from Colab.");
  return record;
}

async function colabRequest(
  config: ColabConfig,
  token: string,
  method: string,
  route: string,
  signal: AbortSignal,
  body?: Args,
): Promise<unknown> {
  const response = await fetchChecked(
    config.apiBaseUrl + route,
    {
      method,
      headers: buildAuthHeaders(token),
      signal,
      body: body && JSON.stringify(body),
    },
    "Colab API",
  );
  if (method === "DELETE") {
    await response.body?.cancel().catch(() => undefined);
    return {};
  }
  return readJson(response);
}

function pathSegment(value: string): string {
  if (!value || value === "." || value === ".." || /[/\\]/.test(value)) {
    throw new ColabDriverError("INVALID_ARGUMENT", "Invalid remote path segment or resource ID.");
  }
  return encodeURIComponent(value);
}

function normalizeRuntimeId(value: string): string {
  const id = value.replace(/^runtimes\//, "");
  pathSegment(id);
  return id;
}

function normalizeVariant(value: unknown): ColabRuntimeSpecKey["variant"] | undefined {
  const raw = nonemptyString(value)?.toUpperCase();
  if (raw === "VARIANT_CPU" || raw === "CPU") return "VARIANT_CPU";
  if (raw === "VARIANT_GPU" || raw === "GPU") return "VARIANT_GPU";
  if (raw === "VARIANT_TPU" || raw === "TPU") return "VARIANT_TPU";
  return undefined;
}

function normalizeShape(value: unknown): ColabRuntimeSpecKey["shape"] | undefined {
  const raw = nonemptyString(value)?.toUpperCase();
  if (raw === "SHAPE_STANDARD" || raw === "STANDARD") return "SHAPE_STANDARD";
  if (raw === "SHAPE_HIGHMEM" || raw === "HIGHMEM" || raw === "HIGH_RAM") return "SHAPE_HIGHMEM";
  return undefined;
}

function tryResolveRuntimeSpecKey(
  rawSpec: unknown,
  gpuType?: unknown,
  shapeInput?: unknown,
): ColabRuntimeSpecKey | undefined {
  const explicitShape = normalizeShape(shapeInput);
  const specObj = asRecord(rawSpec);
  if (specObj) {
    const keyObj = asRecord(specObj.key) ?? specObj;
    const variant = normalizeVariant(keyObj.variant);
    const accelerator = nonemptyString(keyObj.accelerator)?.toUpperCase();
    const shape = normalizeShape(keyObj.shape) ?? explicitShape ?? "SHAPE_STANDARD";
    if (variant && accelerator) return { variant, accelerator, shape };
  }

  const specStr = nonemptyString(rawSpec);
  if (specStr) {
    const match = /^(gpu|cpu|tpu)[-_]([a-z0-9]+)(?:[-_](standard|highmem|high_ram))?$/i.exec(
      specStr,
    );
    if (match) {
      const variant = normalizeVariant(match[1])!;
      const token = match[2]!.toUpperCase();
      const shapeFromStr = match[3] ? normalizeShape(match[3]) : undefined;
      if (variant === "VARIANT_CPU" && (token === "STANDARD" || token === "HIGHMEM")) {
        return {
          variant,
          accelerator: "NONE",
          shape:
            token === "HIGHMEM"
              ? "SHAPE_HIGHMEM"
              : (shapeFromStr ?? explicitShape ?? "SHAPE_STANDARD"),
        };
      }
      return {
        variant,
        accelerator: token,
        shape: shapeFromStr ?? explicitShape ?? "SHAPE_STANDARD",
      };
    }
  }

  const gpu = nonemptyString(gpuType)?.toUpperCase();
  if (gpu) {
    return {
      variant: "VARIANT_GPU",
      accelerator: gpu,
      shape: explicitShape ?? "SHAPE_STANDARD",
    };
  }
  return undefined;
}

function resolveRuntimeSpecKey(args: Args, config: ColabConfig): ColabRuntimeSpecKey {
  const explicitObj =
    args.runtimeSpecKey ??
    (asRecord(args.runtimeSpec) ? args.runtimeSpec : undefined) ??
    (nonemptyString(args.variant) && nonemptyString(args.accelerator)
      ? { variant: args.variant, accelerator: args.accelerator, shape: args.shape }
      : undefined);
  const spec =
    tryResolveRuntimeSpecKey(
      explicitObj ?? args.runtimeSpec ?? config.rawRuntimeSpec,
      args.gpuType ?? config.gpuType,
      args.shape ?? config.rawShape,
    ) ?? config.runtimeSpecKey;
  if (!spec) {
    throw new ColabDriverError(
      "INVALID_ARGUMENT",
      "Unable to resolve Colab v1beta runtimeSpec { variant, accelerator, shape }.",
    );
  }
  return spec;
}

function runtimeRoute(id: string): string {
  return `/runtimes/${pathSegment(id)}`;
}

function operationRoute(name: string): string {
  const stripped = name.replace(/^\/+/, "");
  if (!stripped.startsWith("operations/")) {
    throw new ColabDriverError("INVALID_RESPONSE", "Expected a Colab operation resource name.");
  }
  const rest = stripped.slice("operations/".length);
  if (!rest) {
    throw new ColabDriverError("INVALID_RESPONSE", "Colab operation name is empty.");
  }
  return `/operations/${rest.split("/").map(pathSegment).join("/")}`;
}

function extractOperationRuntimeName(operation: Args): string | undefined {
  const response = asRecord(operation.response);
  const responseName =
    nonemptyString(response?.name) ??
    nonemptyString(response?.runtimeName) ??
    nonemptyString(response?.runtimeId);
  if (responseName) return responseName;
  const target = nonemptyString(asRecord(operation.metadata)?.target);
  return target?.startsWith("runtimes/") ? target : undefined;
}

function assertOperationSucceeded(operation: Args): void {
  const opError = asRecord(operation.error);
  if (!opError) return;
  const message = nonemptyString(opError.message) ?? "Colab runtime creation operation failed.";
  const code = typeof opError.code === "number" ? opError.code : undefined;
  throw new ColabDriverError("OPERATION_FAILED", message, code);
}

async function waitForOperation(
  config: ColabConfig,
  token: string,
  initial: Args,
  signal: AbortSignal,
): Promise<Args> {
  let current = initial;
  const opName = nonemptyString(current.name);
  if (!opName) {
    throw new ColabDriverError("INVALID_RESPONSE", "Colab operation is missing its name.");
  }
  const route = operationRoute(opName);
  for (let attempt = 0; attempt < RUNTIME_POLL_ATTEMPTS; attempt++) {
    assertOperationSucceeded(current);
    if (current.done === true) return current;
    if (attempt + 1 < RUNTIME_POLL_ATTEMPTS) {
      await delay(RUNTIME_POLL_INTERVAL_MS, undefined, { signal });
      current = requireObject(await colabRequest(config, token, "GET", route, signal));
    }
  }
  assertOperationSucceeded(current);
  if (current.done === true) return current;
  throw new ColabDriverError(
    "TIMEOUT",
    "Colab runtime creation operation did not complete in time.",
  );
}

function buildCreateRuntimeRoute(args: Args): string {
  const params = new URLSearchParams();
  const requestId = nonemptyString(args.requestId);
  const runtimeId = nonemptyString(args.runtimeId);
  if (requestId) params.set("requestId", requestId);
  if (runtimeId) {
    pathSegment(runtimeId);
    params.set("runtimeId", runtimeId);
  }
  const query = params.toString();
  return query ? `/runtimes?${query}` : "/runtimes";
}

async function createRuntime(
  config: ColabConfig,
  token: string,
  args: Args,
  signal: AbortSignal,
  onRuntimeId?: (runtimeId: string) => void,
) {
  const runtimeSpec = resolveRuntimeSpecKey(args, config);
  const data = requireObject(
    await colabRequest(config, token, "POST", buildCreateRuntimeRoute(args), signal, {
      runtimeSpec,
    }),
  );
  const rawName =
    nonemptyString(data.name) ?? nonemptyString(data.runtimeName) ?? nonemptyString(data.runtimeId);

  if (rawName?.startsWith("operations/")) {
    const initialTarget = extractOperationRuntimeName(data);
    if (initialTarget) {
      onRuntimeId?.(normalizeRuntimeId(initialTarget));
    }
    const completed = await waitForOperation(config, token, data, signal);
    const runtimeObj = asRecord(completed.response) ?? {};
    const finalName = extractOperationRuntimeName(completed);
    if (!finalName) {
      throw new ColabDriverError(
        "INVALID_RESPONSE",
        "Completed Colab createRuntime operation returned no runtime name.",
      );
    }
    const runtimeId = normalizeRuntimeId(finalName);
    onRuntimeId?.(runtimeId);
    return {
      ...runtimeObj,
      runtimeId,
      runtimeName: `runtimes/${runtimeId}`,
      runtimeSpec,
      operationName: rawName,
    };
  }

  if (!rawName)
    throw new ColabDriverError("INVALID_RESPONSE", "Colab created no identifiable runtime.");
  const runtimeId = normalizeRuntimeId(rawName);
  onRuntimeId?.(runtimeId);
  return { ...data, runtimeId, runtimeName: `runtimes/${runtimeId}`, runtimeSpec };
}

function remoteFileRoute(remotePath: string): string {
  if (remotePath.includes("\0")) {
    throw new ColabDriverError("INVALID_ARGUMENT", "Invalid remote file path.");
  }
  return remotePath.replace(/^\/+/, "").split("/").map(pathSegment).join("/");
}

function renderRemotePath(value: string): string {
  remoteFileRoute(value);
  return "/" + value.replace(/^\/+/, "");
}

async function deleteRuntime(
  config: ColabConfig,
  token: string,
  runtimeId: string,
  renderSignal?: AbortSignal,
) {
  const backoff = [200, 600];
  const cleanupSignal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
  for (let attempt = 0; ; attempt++) {
    try {
      await colabRequest(config, token, "DELETE", runtimeRoute(runtimeId), cleanupSignal);
      return;
    } catch (error) {
      const { code, statusCode } = classifyError(error);
      if (statusCode === 404 || statusCode === 410) return;
      const transient =
        code === "NETWORK_ERROR" ||
        code === "TIMEOUT" ||
        statusCode === 429 ||
        (typeof statusCode === "number" && statusCode >= 500);
      const wait = backoff[attempt];
      if (!transient || wait === undefined || cleanupSignal.aborted) throw error;
      if (!renderSignal?.aborted) {
        try {
          await delay(wait, undefined, { signal: renderSignal });
        } catch (error) {
          if (!renderSignal?.aborted) throw error;
        }
      }
    }
  }
}

async function uploadFile(
  credentials: Credentials,
  localPath: string,
  remotePath: string,
  signal: AbortSignal,
) {
  const route = `/api/contents/${remoteFileRoute(remotePath)}`;
  const info = await stat(localPath);
  if (!info.isFile())
    throw new ColabDriverError("INVALID_ARTIFACT", "Upload requires a regular file.");
  const hash = createHash("sha256");
  let bytes = 0;
  const prefix = '{"type":"file","format":"base64","content":"';
  const suffix = '"}';
  let streamCompleted = false;
  const source = fs.createReadStream(localPath, { signal, highWaterMark: 3 * 64 * 1024 });
  const body = Readable.from(
    (async function* () {
      yield prefix;
      let carry: Buffer = Buffer.alloc(0);
      for await (const chunk of source as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        hash.update(chunk);
        const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        const end = data.length - (data.length % 3);
        yield data.subarray(0, end).toString("base64");
        carry = data.subarray(end);
      }
      if (bytes !== info.size) throw new Error("Upload file size changed during transfer.");
      yield carry.toString("base64") + suffix;
      streamCompleted = true;
    })(),
  );
  const request: RequestInit & { duplex: "half" } = {
    method: "PUT",
    headers: {
      ...proxyHeaders(credentials.token),
      "Content-Length": String(prefix.length + 4 * Math.ceil(info.size / 3) + suffix.length),
    },
    signal,
    duplex: "half",
    body: Readable.toWeb(body) as ReadableStream<Uint8Array>,
  };
  try {
    const response = await fetchChecked(credentials.url + route, request, "Jupyter upload");
    await response.body?.cancel().catch(() => undefined);
    if (!streamCompleted) {
      throw new ColabDriverError("INVALID_RESPONSE", "Jupyter acknowledged an incomplete upload.");
    }
    return { remotePath, bytes, sha256: hash.digest("hex") };
  } finally {
    body.destroy();
    source.destroy();
  }
}

function fetchRemoteFile(credentials: Credentials, remotePath: string, signal: AbortSignal) {
  return fetchChecked(
    `${credentials.url}/files/${remoteFileRoute(remotePath)}`,
    { headers: proxyHeaders(credentials.token), method: "GET", signal },
    "Jupyter download",
  );
}

async function downloadFile(
  credentials: Credentials,
  remotePath: string,
  localPath: string,
  signal: AbortSignal,
) {
  await mkdir(path.dirname(localPath), { recursive: true });
  const response = await fetchRemoteFile(credentials, remotePath, signal);
  if (!response.body)
    throw new ColabDriverError("INVALID_ARTIFACT", "Jupyter returned an empty file.");
  const staging = `${localPath}.${randomUUID()}.tmp`;
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          bytes += chunk.length;
          hash.update(chunk);
          yield chunk;
        }
      },
      fs.createWriteStream(staging, { flags: "wx" }),
      { signal },
    );
    signal.throwIfAborted();
    if (!bytes) throw new ColabDriverError("INVALID_ARTIFACT", "Jupyter returned an empty file.");
    await rename(staging, localPath);
    return { localPath, bytes, sha256: hash.digest("hex") };
  } finally {
    await rm(staging, { force: true });
  }
}

function inspectFile(file: string) {
  if (!fs.statSync(file).isFile()) throw new Error("Expected a regular file.");
  const { sha256, size } = sha256FileStream(file);
  if (!size) throw new Error("File is empty.");
  return { path: file, bytes: size, sha256 };
}

function verifyArtifact(
  input: ToolVerifyInput,
): ToolVerifyResult & { metrics: { files: ReturnType<typeof inspectFile>[] } } {
  const paths = [
    ...new Set([...(input.filePath ? [input.filePath] : []), ...(input.artifactPaths ?? [])]),
  ];
  const files: Array<{ path: string; bytes: number; sha256: string }> = [];
  const blockingIssues: string[] = [];
  if (!paths.length) blockingIssues.push("No artifact paths provided.");
  for (const file of paths) {
    try {
      files.push(inspectFile(file));
    } catch {
      blockingIssues.push(`Artifact must be a readable, nonempty file: ${file}`);
    }
  }
  return { ok: !blockingIssues.length, blockingIssues, warnings: [], metrics: { files } };
}

type Execution = {
  code: string;
  runtimeId?: string;
  sessionId?: string;
  timeoutSec: number;
  execEndpointUrl?: string;
  credentials?: Credentials;
  proxyToken?: string;
};

function runKernelCode(
  credentials: Credentials,
  kernelId: string,
  sessionId: string,
  code: string,
  signal: AbortSignal,
  secrets: readonly (string | undefined)[],
): Promise<ToolInvokeResult> {
  signal.throwIfAborted();
  const url = new URL(`${credentials.url}/api/kernels/${pathSegment(kernelId)}/channels`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("session_id", sessionId);
  // Node's global WebSocket accepts a headers option beyond the DOM typings.
  const NodeWebSocket = globalThis.WebSocket as unknown as new (
    url: URL,
    options: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new NodeWebSocket(url, { headers: proxyHeaders(credentials.token) });
  const messageId = randomUUID();
  return new Promise((resolve, reject) => {
    let settled = false;
    let reply: Args | undefined;
    let idle = false;
    let stdout = "";
    let stderr = "";

    function finish(result?: ToolInvokeResult, error?: unknown) {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (result) resolve(result);
      else reject(error);
      socket.close();
    }

    function onAbort() {
      finish(undefined, signal.reason);
    }

    function onDisconnect() {
      finish(
        undefined,
        new ColabDriverError("NETWORK_ERROR", "The Jupyter kernel channel disconnected."),
      );
    }

    signal.addEventListener("abort", onAbort, { once: true });
    socket.addEventListener("error", onDisconnect, { once: true });
    socket.addEventListener("close", onDisconnect, { once: true });
    socket.addEventListener(
      "open",
      () => {
        try {
          socket.send(
            JSON.stringify({
              header: {
                msg_id: messageId,
                username: "agentforge",
                session: sessionId,
                date: new Date().toISOString(),
                msg_type: "execute_request",
                version: "5.3",
              },
              parent_header: {},
              metadata: {},
              content: {
                code,
                silent: false,
                store_history: false,
                allow_stdin: false,
                stop_on_error: true,
                user_expressions: {},
              },
              channel: "shell",
              buffers: [],
            }),
          );
        } catch {
          onDisconnect();
        }
      },
      { once: true },
    );
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let message: Args | undefined;
      try {
        message = asRecord(JSON.parse(event.data));
      } catch {
        return;
      }
      if (asRecord(message?.parent_header)?.msg_id !== messageId) return;
      const type = asRecord(message?.header)?.msg_type;
      const content = asRecord(message?.content);
      if (!content) return;
      if (type === "stream" && typeof content.text === "string") {
        if (content.name === "stderr") stderr = keepLogTail(stderr + content.text, secrets);
        else stdout = keepLogTail(stdout + content.text, secrets);
      }
      if (type === "execute_reply") reply = content;
      if (type === "status" && content.execution_state === "idle") idle = true;
      if (reply && idle) {
        finish({
          ok: reply.status === "ok",
          stdout,
          stderr,
          error:
            reply.status === "ok"
              ? undefined
              : (nonemptyString(reply.evalue) ?? "Jupyter execution failed."),
        });
      }
    });
  });
}

async function execJob(
  execution: Execution,
  oauthToken: string,
  signal: AbortSignal,
): Promise<ToolInvokeResult> {
  const { code, sessionId, runtimeId, timeoutSec, execEndpointUrl, credentials, proxyToken } =
    execution;
  const secrets = [oauthToken, credentials?.token, proxyToken];
  let result: ToolInvokeResult;
  if (execEndpointUrl) {
    const endpoint = assertSafeHttpBaseUrl(execEndpointUrl);
    const auth = proxyToken ?? credentials?.token;
    const response = await fetchChecked(
      endpoint.href,
      {
        method: "POST",
        headers: auth ? proxyHeaders(auth) : buildAuthHeaders(oauthToken),
        signal,
        body: JSON.stringify({ code, sessionId, runtimeId, timeoutSec }),
      },
      "Colab execution endpoint",
    );
    const data = requireObject(await readJson(response));
    const exitCode = typeof data.exitCode === "number" ? data.exitCode : undefined;
    const error = nonemptyString(data.error);
    const failed = ["error", "failed", "aborted", "cancelled", "canceled", "timeout"].includes(
      nonemptyString(data.status)?.toLowerCase() ?? "",
    );
    const ok =
      response.status !== 202 &&
      data.ok !== false &&
      !failed &&
      !error &&
      (exitCode === undefined || exitCode === 0);
    result = {
      ok,
      exitCode,
      stdout: nonemptyString(data.stdout),
      stderr: nonemptyString(data.stderr),
      error: ok ? undefined : (error ?? "Colab execution endpoint reported a failed job."),
    };
  } else if (credentials && typeof globalThis.WebSocket === "function") {
    result = await execJupyter(credentials, code, signal, secrets);
  } else {
    result = {
      ok: false,
      error: "Remote execution requires execEndpointUrl or Jupyter WebSocket support.",
    };
  }

  return {
    ...result,
    error: result.error && excerpt(result.error, secrets),
    stderr: result.stderr && excerpt(result.stderr, secrets),
    stdout: result.stdout && excerpt(result.stdout, secrets),
  };
}

async function execJupyter(
  credentials: Credentials,
  code: string,
  signal: AbortSignal,
  secrets: readonly (string | undefined)[],
): Promise<ToolInvokeResult> {
  signal.throwIfAborted();
  const sessionsUrl = `${credentials.url}/api/sessions`;
  const name = `agentforge-${randomUUID()}`;
  const headers = proxyHeaders(credentials.token);
  const response = await fetchChecked(
    sessionsUrl,
    {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
      body: JSON.stringify({ name, path: name, type: "console", kernel: { name: "python3" } }),
    },
    "Jupyter session creation",
  );
  const session = requireObject(await readJson(response));
  const id = nonemptyString(session.id);
  if (!id) throw new ColabDriverError("INVALID_RESPONSE", "Jupyter returned no session ID.");
  const sessionUrl = `${sessionsUrl}/${pathSegment(id)}`;
  let result: ToolInvokeResult;
  let sessionTeardownWarning: string | undefined;
  try {
    const kernelId = nonemptyString(asRecord(session.kernel)?.id);
    if (!kernelId) throw new ColabDriverError("INVALID_RESPONSE", "Jupyter returned no kernel ID.");
    result = await runKernelCode(credentials, kernelId, id, code, signal, secrets);
  } catch (error) {
    result = { ok: false, error: classifyError(error).message };
  } finally {
    try {
      const deleted = await fetchChecked(
        sessionUrl,
        {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
        },
        "Jupyter session deletion",
      );
      await deleted.body?.cancel().catch(() => undefined);
    } catch (error) {
      sessionTeardownWarning = excerpt(classifyError(error).message, secrets);
    }
  }
  return { ...result, ...(sessionTeardownWarning ? { data: { sessionTeardownWarning } } : {}) };
}

function resolveLocalPath(value: string, cwd?: string): string {
  return path.resolve(cwd ?? process.cwd(), value);
}

function requestTimeoutMs(
  req: ToolInvokeRequest,
  config: ColabConfig,
  slot?: ToolDriverSlotConfig,
): number {
  const maxMs = config.maxRuntimeSec * 1_000;
  const value = req.timeoutMs ?? (slot?.timeoutSec === undefined ? maxMs : slot.timeoutSec * 1_000);
  return Number.isFinite(value) ? Math.max(1, Math.min(maxMs, Math.floor(value))) : maxMs;
}

function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function runtimeCredentials(data: unknown): Credentials | undefined {
  const info = asRecord(asRecord(data)?.connectionInfo);
  const url = nonemptyString(info?.url);
  const token = nonemptyString(info?.token);
  if (url && token) return { url: baseUrl(url), token };
}

async function waitForRuntime(
  config: ColabConfig,
  token: string,
  runtimeId: string,
  signal: AbortSignal,
) {
  for (let attempt = 0; attempt < RUNTIME_POLL_ATTEMPTS; attempt++) {
    const runtime = await colabRequest(config, token, "GET", runtimeRoute(runtimeId), signal);
    const credentials = runtimeCredentials(runtime);
    if (credentials) return credentials;
    if (attempt + 1 < RUNTIME_POLL_ATTEMPTS)
      await delay(RUNTIME_POLL_INTERVAL_MS, undefined, { signal });
  }
  throw new ColabDriverError(
    "TIMEOUT",
    "Colab runtime did not publish Jupyter connection information.",
  );
}

function pythonString(value: string): string {
  return JSON.stringify(value).replaceAll(/[^\x20-\x7e]/gu, (character) => {
    const point = character.codePointAt(0)!;
    return point <= 0xffff
      ? `\\u${point.toString(16).padStart(4, "0")}`
      : `\\U${point.toString(16).padStart(8, "0")}`;
  });
}

function blenderCode(
  scenePath: string | undefined,
  scriptPath: string | undefined,
  remoteOutputPath: string,
  args: Args,
  frames?: number[],
  blenderArguments?: string[],
): string {
  const names = [
    "frameStart",
    "frameEnd",
    "step",
    "width",
    "height",
    "samples",
    "engine",
    "device",
    "fps",
    "crf",
  ];
  const settings = Object.fromEntries(names.map((name) => [name, args[name]]));
  const videoSetup = `if bpy.app.version >= (5, 0, 0):
    render.image_settings.media_type = "VIDEO"
else:
    render.image_settings.file_format = "FFMPEG"
render.ffmpeg.format = "MPEG4"
render.ffmpeg.codec = "H264"
if settings.get("crf") is not None:
    crf = int(settings["crf"])
    presets = [(0, "LOSSLESS"), (17, "PERC_LOSSLESS"), (20, "HIGH"), (23, "MEDIUM"),
               (26, "LOW"), (29, "VERYLOW"), (32, "LOWEST")]
    render.ffmpeg.constant_rate_factor = min(presets, key=lambda entry: abs(crf - entry[0]))[1]
`;
  const frameSetup = `import pathlib
if hasattr(render.image_settings, "media_type"):
    render.image_settings.media_type = "IMAGE"
render.image_settings.file_format = "PNG"
out = pathlib.Path(${pythonString(remoteOutputPath)})
for frame in ${JSON.stringify(frames ?? [])}:
    scene.frame_set(frame)
    render.filepath = str(out / f"frame-{frame:04d}.png")
    if "FINISHED" not in bpy.ops.render.render(write_still=True):
        raise RuntimeError(f"Blender failed to render frame {frame}.")
`;
  const setup = `import bpy, json
settings = json.loads(${pythonString(JSON.stringify(settings))})
scene = bpy.context.scene
render = scene.render
for key, owner, prop in (
    ("frameStart", scene, "frame_start"), ("frameEnd", scene, "frame_end"),
    ("step", scene, "frame_step"), ("width", render, "resolution_x"),
    ("height", render, "resolution_y"), ("fps", render, "fps"),
):
    if settings.get(key) is not None:
        setattr(owner, prop, int(settings[key]))
if settings.get("width") is not None or settings.get("height") is not None:
    render.resolution_percentage = 100
if settings.get("engine") == "EEVEE":
    eevee_ids = {item.identifier for item in render.bl_rna.properties["engine"].enum_items}
    if bpy.app.version >= (5, 0, 0) and "BLENDER_EEVEE" in eevee_ids:
        render.engine = "BLENDER_EEVEE"
    elif "BLENDER_EEVEE_NEXT" in eevee_ids:
        render.engine = "BLENDER_EEVEE_NEXT"
    else:
        render.engine = "BLENDER_EEVEE"
if settings.get("engine") == "CYCLES":
    render.engine = "CYCLES"
if settings.get("samples") is not None:
    if render.engine == "CYCLES":
        scene.cycles.samples = int(settings["samples"])
    elif hasattr(scene, "eevee") and hasattr(scene.eevee, "taa_render_samples"):
        scene.eevee.taa_render_samples = int(settings["samples"])
if render.engine == "CYCLES":
    preference = settings.get("device", "auto")
    scene.cycles.device = "CPU"
    if preference != "cpu":
        preferences = bpy.context.preferences.addons["cycles"].preferences
        for backend in ("OPTIX", "CUDA"):
            try:
                preferences.compute_device_type = backend
                preferences.refresh_devices()
            except (TypeError, RuntimeError):
                continue
            for device in preferences.devices:
                device.use = device.type == backend
            if any(device.use for device in preferences.devices):
                scene.cycles.device = "GPU"
                break
        if preference == "gpu" and scene.cycles.device != "GPU":
            raise RuntimeError("No usable Cycles GPU detected.")
${frames === undefined ? videoSetup : frameSetup}
`;
  const archive = nonemptyString(args.blenderArchivePath);
  const installDir =
    nonemptyString(args.blenderInstallDir) ?? (archive ? "/content/agentforge-blender" : undefined);
  const base = `import json, os, pathlib, shutil, subprocess, tarfile, tempfile

def ensureBlenderAvailable():
    executable = shutil.which("blender")
    if executable:
        return executable
    archive = ${archive ? pythonString(archive) : "None"}
    directory = ${installDir ? `pathlib.Path(${pythonString(installDir)})` : "None"}
    def installed():
        for candidate in sorted(directory.rglob("blender")):
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate.resolve())
        return None
    if directory is not None:
        executable = installed()
        if executable:
            return executable
        if archive and pathlib.Path(archive).is_file():
            directory.mkdir(parents=True, exist_ok=True)
            with tarfile.open(archive) as package:
                package.extractall(directory, filter="data")
            executable = installed()
            if executable:
                return executable
    raise RuntimeError("Blender is unavailable on the Colab VM. Install blender on PATH or mount a Blender Linux tar archive and set blenderArchivePath or blenderInstallDir.")

output = pathlib.Path(${pythonString(remoteOutputPath)})
options = [ensureBlenderAvailable(), "-b", "--factory-startup", "--disable-autoexec"]
scene = ${scenePath ? pythonString(scenePath) : "None"}
if scene:
    options.append(scene)
options += ["--python-exit-code", "1"]
script = ${scriptPath ? pythonString(scriptPath) : "None"}
if script:
    options += ["--python", script]
`;
  if (blenderArguments) {
    return (
      base +
      `output.mkdir(parents=True, exist_ok=True)
arguments = json.loads(${pythonString(JSON.stringify(blenderArguments))})
subprocess.run(options + ["--"] + arguments, check=True)
(output / "manifest.json").write_text(json.dumps(sorted(p.name for p in output.glob("*.png") if p.is_file() and p.stat().st_size)), encoding="utf-8")
`
    );
  }
  const directory = frames === undefined ? "output.parent" : "output";
  const videoRender = ` + ["-o", str(staging / "render"), "-a"], check=True)
    artifacts = list(staging.glob("*.mp4"))
    if len(artifacts) != 1:
        raise RuntimeError("Blender did not produce a single MP4 artifact.")
    shutil.move(str(artifacts[0]), output)
`;
  return (
    base +
    `${directory}.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(dir=${directory}) as temp:
    staging = pathlib.Path(temp)
    setup = staging / "configure_render.py"
    setup.write_text(${pythonString(setup)}, encoding="utf-8")
    subprocess.run(options + ["--python", str(setup)]${frames === undefined ? videoRender : ", check=True)"}
`
  );
}

type FileUpload = { localPath: string; remotePath: string };

function parseTransferFiles(
  value: unknown,
  cwd: string | undefined,
  direction: "upload" | "download",
): FileUpload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ColabDriverError(
      "INVALID_ARGUMENT",
      "Expected an array of localPath/remotePath file bindings.",
    );
  }
  return value.map((item: unknown) => {
    const file = requireObject(item);
    const localPath = resolveLocalPath(requiredString(file, "localPath"), cwd);
    const remotePath = renderRemotePath(requiredString(file, "remotePath"));
    if (direction === "upload" && !fs.statSync(localPath, { throwIfNoEntry: false })?.isFile()) {
      throw new ColabDriverError(
        "INVALID_ARTIFACT",
        "Each extraFiles localPath must be a readable file.",
      );
    }
    return { localPath, remotePath };
  });
}

function sequenceFrames(args: Args): number[] {
  const start = args.startFrame ?? args.frameStart ?? 1;
  const end = args.endFrame ?? args.frameEnd ?? start;
  const step = args.step ?? 1;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    typeof step !== "number" ||
    ![start, end, step].every(Number.isSafeInteger) ||
    start < 0 ||
    step < 1 ||
    end < start ||
    end > 1_048_574 ||
    (end - start) / step >= 100_000
  ) {
    throw new ColabDriverError(
      "INVALID_ARGUMENT",
      "Provide a valid PNG frame range and positive step (up to 100,000 frames).",
    );
  }
  return Array.from(
    { length: Math.floor((end - start) / step) + 1 },
    (_, index) => start + index * step,
  );
}

function frameFilename(frame: number): string {
  return `frame-${String(frame).padStart(4, "0")}.png`;
}

function readRenderManifest(data: unknown): string[] {
  if (
    !Array.isArray(data) ||
    !data.every(
      (name): name is string =>
        typeof name === "string" && /^[A-Za-z0-9._-]*frame-\d+\.png$/.test(name),
    )
  ) {
    throw new ColabDriverError("INVALID_RESPONSE", "Invalid remote Blender PNG manifest.");
  }
  return [...new Set(data)];
}

async function makeUploadDirectories(
  credentials: Credentials,
  files: FileUpload[],
  signal: AbortSignal,
) {
  const created = new Set(["/", "/content"]);
  for (const { remotePath } of files) {
    let directory = "";
    for (const part of path.posix.dirname(remotePath).split("/").filter(Boolean)) {
      directory += "/" + part;
      if (created.has(directory)) continue;
      const url = `${credentials.url}/api/contents/${remoteFileRoute(directory)}`;
      try {
        const response = await fetchChecked(
          url,
          {
            method: "PUT",
            headers: proxyHeaders(credentials.token),
            signal,
            body: JSON.stringify({ type: "directory" }),
          },
          "Jupyter directory creation",
        );
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        if (!(error instanceof ColabDriverError) || error.statusCode !== 409) throw error;
        const existing = await fetchChecked(
          url + "?content=0",
          {
            headers: proxyHeaders(credentials.token),
            signal,
          },
          "Jupyter directory lookup",
        );
        if (requireObject(await readJson(existing)).type !== "directory") throw error;
      }
      created.add(directory);
    }
  }
}

async function runBlenderRender(
  config: ColabConfig,
  token: string,
  args: Args,
  req: ToolInvokeRequest,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ToolInvokeResult> {
  const helperArgs = args.blenderArguments;
  if (
    helperArgs !== undefined &&
    (!Array.isArray(helperArgs) || !helperArgs.every((arg) => typeof arg === "string"))
  ) {
    throw new ColabDriverError("INVALID_ARGUMENT", "blenderArguments must be an array of strings.");
  }
  const hasHelper = Array.isArray(helperArgs);
  const blend = nonemptyString(args.blendPath);
  const blendPath = blend && resolveLocalPath(blend, req.cwd);
  const blendSha256 = blendPath
    ? verifyArtifact({ filePath: blendPath }).metrics.files[0]?.sha256
    : undefined;
  if ((!hasHelper || blendPath) && !blendSha256) {
    throw new ColabDriverError("INVALID_ARTIFACT", "blendPath must be a readable, nonempty file.");
  }
  const script = nonemptyString(args.scriptPath);
  const scriptPath = script && resolveLocalPath(script, req.cwd);
  if ((hasHelper && !scriptPath) || (scriptPath && !verifyArtifact({ filePath: scriptPath }).ok)) {
    throw new ColabDriverError("INVALID_ARTIFACT", "scriptPath must be a readable, nonempty file.");
  }
  const isSequence = args.outputFormat === "png_sequence";
  if (hasHelper && !isSequence) {
    throw new ColabDriverError(
      "INVALID_ARGUMENT",
      "A Blender helper render requires PNG sequence output.",
    );
  }
  const outDir = nonemptyString(args.outDir);
  const output =
    nonemptyString(args.outputMp4Path) ??
    nonemptyString(args.outputPath) ??
    nonemptyString(args.encodeMp4Path);
  if ((isSequence && !outDir) || (!outDir && !output)) {
    throw new ColabDriverError(
      "INVALID_ARGUMENT",
      isSequence
        ? "Provide outDir for PNG sequence output."
        : "Provide outDir, outputMp4Path, or outputPath.",
    );
  }
  const localOutDir = resolveLocalPath(outDir ?? ".", req.cwd);
  const localOutput = resolveLocalPath(output ?? path.join(localOutDir, "output.mp4"), req.cwd);
  const remoteOutput = renderRemotePath(
    nonemptyString(args.remoteOutputPath) ??
      (isSequence ? "/content/frames" : "/content/output.mp4"),
  );
  const remoteScene = blendPath ? "/content/scene.blend" : undefined;
  const remoteScript = scriptPath ? "/content/render_job.py" : undefined;
  const extraFiles = parseTransferFiles(args.extraFiles, req.cwd, "upload");
  const extraOutputs = parseTransferFiles(args.extraOutputs, req.cwd, "download");
  const uploads = [...extraFiles];
  if (blendPath && remoteScene) uploads.unshift({ localPath: blendPath, remotePath: remoteScene });
  if (scriptPath && remoteScript) uploads.push({ localPath: scriptPath, remotePath: remoteScript });
  const remoteInputs = new Set(uploads.map((file) => file.remotePath));
  if (
    remoteInputs.size !== uploads.length ||
    [...remoteInputs].some(
      (remote) =>
        remote === remoteOutput ||
        remoteOutput.startsWith(remote + "/") ||
        (isSequence && remote.startsWith(remoteOutput + "/")) ||
        extraOutputs.some((file) => file.remotePath === remote),
    )
  ) {
    throw new ColabDriverError(
      "INVALID_ARGUMENT",
      "Blender input and output remote paths must be distinct.",
    );
  }
  const comparablePath = (file: string) =>
    process.platform === "win32" ? file.toLowerCase() : file;
  const localInputs = new Set(uploads.map((file) => comparablePath(file.localPath)));
  const assertOutputPath = (file: string) => {
    if (localInputs.has(comparablePath(file))) {
      throw new ColabDriverError(
        "INVALID_ARGUMENT",
        "The output path must differ from the input paths.",
      );
    }
  };
  const execEndpointUrl = nonemptyString(args.execEndpointUrl) ?? config.execEndpointUrl;
  if (execEndpointUrl) assertSafeHttpBaseUrl(execEndpointUrl);
  const skippedFiles: string[] = [];
  const renderedFiles: string[] = [];
  const outputs = [...extraOutputs];
  let requestedFrames: number[] | undefined;
  if (isSequence && !hasHelper) {
    requestedFrames = sequenceFrames(args).filter((frame) => {
      const filename = frameFilename(frame);
      const localPath = path.join(localOutDir, filename);
      assertOutputPath(localPath);
      const stat =
        args.resume === true ? fs.statSync(localPath, { throwIfNoEntry: false }) : undefined;
      if (stat?.isFile() && stat.size > 0) {
        skippedFiles.push(localPath);
        return false;
      }
      outputs.push({ localPath, remotePath: remoteOutput + "/" + filename });
      return true;
    });
    if (requestedFrames.length === 0 && extraOutputs.length === 0) {
      return {
        ok: true,
        outputPaths: skippedFiles,
        data: { blendSha256, renderedFiles, skippedFiles, teardownOk: true },
      };
    }
  } else if (!isSequence) {
    outputs.unshift({ localPath: localOutput, remotePath: remoteOutput });
  }
  for (const { localPath } of outputs) assertOutputPath(localPath);
  if (new Set(outputs.map(({ localPath }) => comparablePath(localPath))).size !== outputs.length) {
    throw new ColabDriverError("INVALID_ARGUMENT", "Blender output paths must be distinct.");
  }
  const code = blenderCode(
    remoteScene,
    remoteScript,
    remoteOutput,
    args,
    requestedFrames,
    helperArgs as string[] | undefined,
  );
  let runtimeId: string | undefined;
  let credentials: Credentials | undefined;
  let outputSha256: string | undefined;
  let teardownOk = false;
  let teardownWarning: string | undefined;
  let sessionTeardownWarning: unknown;
  let failure: string | undefined;
  const outputPaths: string[] = [...skippedFiles];
  try {
    signal.throwIfAborted();
    // Once creation starts, try to obtain the ID even if the caller cancels mid-request.
    const runtime = await createRuntime(
      config,
      token,
      args,
      AbortSignal.timeout(Math.min(timeoutMs, 90_000)),
      (id) => {
        runtimeId = id;
      },
    );
    runtimeId = runtime.runtimeId;
    credentials =
      runtimeCredentials(runtime) ?? (await waitForRuntime(config, token, runtimeId, signal));
    await makeUploadDirectories(credentials, uploads, signal);
    for (const file of uploads) {
      const upload = await uploadFile(credentials, file.localPath, file.remotePath, signal);
      if (file.remotePath === remoteScene && upload.sha256 !== blendSha256) {
        throw new ColabDriverError(
          "INVALID_ARTIFACT",
          "The input blend file changed during upload.",
        );
      }
    }
    const execution = await execJob(
      { code, runtimeId, timeoutSec: Math.ceil(timeoutMs / 1_000), execEndpointUrl, credentials },
      token,
      signal,
    );
    sessionTeardownWarning = execution.data?.sessionTeardownWarning;
    if (!execution.ok)
      throw new ColabDriverError(
        "EXECUTION_FAILED",
        execution.error ?? execution.stderr ?? "Blender execution failed.",
      );
    if (hasHelper) {
      const manifest = await fetchRemoteFile(credentials, remoteOutput + "/manifest.json", signal);
      const frames = readRenderManifest(await readJson(manifest));
      if (!frames.length)
        throw new ColabDriverError(
          "INVALID_ARTIFACT",
          "Remote Blender did not produce any PNG frames.",
        );
      for (const filename of frames) {
        const localPath = path.join(localOutDir, filename);
        assertOutputPath(localPath);
        if (outputs.some((file) => comparablePath(file.localPath) === comparablePath(localPath))) {
          throw new ColabDriverError("INVALID_ARGUMENT", "Blender output paths must be distinct.");
        }
        outputs.push({ localPath, remotePath: remoteOutput + "/" + filename });
      }
    }
    for (const { remotePath, localPath } of outputs) {
      const downloaded = await downloadFile(credentials, remotePath, localPath, signal);
      if (verifyArtifact({ filePath: localPath }).metrics.files[0]?.sha256 !== downloaded.sha256) {
        throw new ColabDriverError(
          "INVALID_ARTIFACT",
          "Downloaded Blender output failed artifact verification.",
        );
      }
      outputPaths.push(localPath);
      if (!isSequence && remotePath === remoteOutput) outputSha256 = downloaded.sha256;
      if (isSequence && remotePath.startsWith(remoteOutput + "/") && localPath.endsWith(".png"))
        renderedFiles.push(localPath);
    }
  } catch (error) {
    failure = excerpt(classifyError(signal.aborted ? signal.reason : error).message, [
      token,
      credentials?.token,
      nonemptyString(args.proxyToken),
    ]);
  } finally {
    if (runtimeId) {
      try {
        await deleteRuntime(config, token, runtimeId, signal);
        teardownOk = true;
      } catch (error) {
        teardownWarning = excerpt(classifyError(error).message, [
          token,
          credentials?.token,
          nonemptyString(args.proxyToken),
        ]);
      }
    }
  }
  return {
    ok: failure === undefined && (isSequence || outputSha256 !== undefined),
    error: failure,
    outputPaths: outputPaths.length ? outputPaths : undefined,
    data: {
      runtimeId,
      blendSha256,
      ...(outputSha256 ? { outputPath: localOutput, outputSha256 } : {}),
      ...(isSequence
        ? {
            renderedFiles,
            skippedFiles,
            frameStart: args.startFrame ?? args.frameStart,
            frameEnd: args.endFrame ?? args.frameEnd,
          }
        : {}),
      teardownOk,
      teardownWarning,
      ...(sessionTeardownWarning ? { sessionTeardownWarning } : {}),
    },
  };
}

function getProxyCredentials(args: Args): Credentials {
  return {
    url: baseUrl(requiredString(args, "jupyterUrl")),
    token: requiredString(args, "proxyToken"),
  };
}

function missingTokenMessage(config: ColabConfig): string {
  return `Missing OAuth access token env var '${config.apiKeyEnv}'.`;
}

export const colabComputeToolDriver: ToolDriverPlugin<ColabComputeCompatProfile> = {
  id: COLAB_COMPUTE_DRIVER_ID,
  pool: "computeBackends",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "3d-blender-modeling" }],

  async probe(slot, ctx) {
    const toolId = slot?.id || COLAB_COMPUTE_DRIVER_ID;
    if (slot?.enabled === false || isComputeDisabled(toolId) || isToolDisabled(toolId)) {
      return {
        toolId,
        available: false,
        status: "disabled",
        detail: "Colab compute is disabled (enabled: false).",
      };
    }
    const env = ctx.env ?? process.env;
    const config = resolveConfig(slot, env);
    try {
      config.apiBaseUrl = baseUrl(config.apiBaseUrl);
    } catch (error) {
      return { toolId, available: false, status: "blocked", detail: classifyError(error).message };
    }
    const token = env[config.apiKeyEnv]?.trim();
    const resolvedPath = redactSecret(config.apiBaseUrl, token);
    if (!token) {
      return {
        toolId,
        available: false,
        status: "blocked",
        resolvedPath,
        detail: missingTokenMessage(config),
        fallbackHint: `Set ${config.apiKeyEnv} with a valid Google Colab OAuth/ADC bearer token and approve enabling this compute backend.`,
      };
    }
    try {
      const timeoutMs = clampInteger(ctx.timeoutMs, 5_000, 1, 10_000);
      const response = await fetchChecked(
        `${config.apiBaseUrl}/runtimespecs`,
        {
          method: "GET",
          headers: buildAuthHeaders(token),
          signal: AbortSignal.timeout(timeoutMs),
        },
        "Colab API",
      );
      const data: unknown = await response.json().catch(() => undefined);
      const specs = Array.isArray(data) ? data : asRecord(data)?.runtimeSpecs;
      const specMap = asRecord(specs);
      const count = Array.isArray(specs) ? specs.length : specMap && Object.keys(specMap).length;
      return {
        toolId,
        available: true,
        status: "ready",
        resolvedPath,
        compat: { ...compatProfile(config), apiBaseUrl: resolvedPath },
        detail: excerpt(
          count === undefined
            ? "Colab API is reachable."
            : `Colab API is reachable (${count} runtime specs).`,
          [token],
        ),
      };
    } catch (error) {
      const failure = classifyError(error);
      return {
        toolId,
        available: false,
        status: failure.code === "AUTH_FAILED" ? "blocked" : "degraded",
        resolvedPath,
        detail: excerpt(failure.message, [token]),
      };
    }
  },

  async invoke(slot, req) {
    const toolId = slot?.id || COLAB_COMPUTE_DRIVER_ID;
    if (slot?.enabled === false || isComputeDisabled(toolId) || isToolDisabled(toolId)) {
      throw new ResourceDisabledError("computeBackends", toolId);
    }
    const env = req.env ?? process.env;
    const config = resolveConfig(slot, env);
    const token = env[config.apiKeyEnv]?.trim();
    const args = req.args ?? {};
    const proxyToken = nonemptyString(args.proxyToken);
    const timeoutMs = requestTimeoutMs(req, config, slot);
    const signal = withTimeout(timeoutMs, req.signal);
    try {
      config.apiBaseUrl = baseUrl(config.apiBaseUrl);
      if (!token) return { ok: false, error: excerpt(missingTokenMessage(config), [proxyToken]) };
      signal.throwIfAborted();
      switch (req.action) {
        case "list_specs":
        case "get_subscription":
        case "list_runtimes": {
          const routes = {
            list_specs: "/runtimespecs",
            get_subscription: "/subscription",
            list_runtimes: "/runtimes",
          };
          const data = await colabRequest(config, token, "GET", routes[req.action], signal);
          return {
            ok: true,
            data: Array.isArray(data)
              ? { [req.action === "list_specs" ? "runtimeSpecs" : "runtimes"]: data }
              : requireObject(data),
          };
        }
        case "create_runtime": {
          let runtimeId: string | undefined;
          try {
            return {
              ok: true,
              data: await createRuntime(config, token, args, signal, (id) => {
                runtimeId = id;
              }),
            };
          } catch (error) {
            if (runtimeId) {
              try {
                await deleteRuntime(config, token, runtimeId, signal);
              } catch (cleanupError) {
                throw new ColabDriverError(
                  "RUNTIME_CLEANUP_FAILED",
                  classifyError(error).message +
                    " Cleanup also failed: " +
                    classifyError(cleanupError).message,
                );
              }
            }
            throw error;
          }
        }
        case "get_runtime":
        case "delete_runtime": {
          const id = normalizeRuntimeId(
            nonemptyString(args.runtimeId) ?? requiredString(args, "runtimeName"),
          );
          if (req.action === "delete_runtime") {
            signal.throwIfAborted();
            await deleteRuntime(config, token, id, signal);
            return { ok: true, data: {} };
          }
          const data = requireObject(
            await colabRequest(config, token, "GET", runtimeRoute(id), signal),
          );
          return { ok: true, data };
        }
        case "upload_file": {
          const credentials = getProxyCredentials(args);
          const localPath = resolveLocalPath(requiredString(args, "localPath"), req.cwd);
          const data = await uploadFile(
            credentials,
            localPath,
            requiredString(args, "remotePath"),
            signal,
          );
          return { ok: true, data };
        }
        case "download_file": {
          const credentials = getProxyCredentials(args);
          const localPath = resolveLocalPath(requiredString(args, "localPath"), req.cwd);
          const data = await downloadFile(
            credentials,
            requiredString(args, "remotePath"),
            localPath,
            signal,
          );
          return { ok: true, data, outputPaths: [localPath] };
        }
        case "exec_job": {
          const execEndpointUrl = nonemptyString(args.execEndpointUrl) ?? config.execEndpointUrl;
          const credentials =
            !execEndpointUrl && nonemptyString(args.jupyterUrl) && proxyToken
              ? getProxyCredentials(args)
              : undefined;
          const timeoutSec = clampInteger(
            args.timeoutSec,
            Math.ceil(timeoutMs / 1_000),
            1,
            Math.ceil(timeoutMs / 1_000),
          );
          return await execJob(
            {
              code: requiredString(args, "code"),
              sessionId: nonemptyString(args.sessionId),
              runtimeId: nonemptyString(args.runtimeId),
              execEndpointUrl,
              credentials,
              proxyToken,
              timeoutSec,
            },
            token,
            withTimeout(Math.min(timeoutMs, timeoutSec * 1_000), signal),
          );
        }
        case "run_blender_render":
          return await runBlenderRender(config, token, args, req, signal, timeoutMs);
        default:
          return {
            ok: false,
            error: excerpt(`Unsupported colab-http-compute action '${req.action}'.`, [
              token,
              proxyToken,
            ]),
          };
      }
    } catch (error) {
      return {
        ok: false,
        error: excerpt(classifyError(signal.aborted ? signal.reason : error).message, [
          token,
          proxyToken,
        ]),
      };
    }
  },

  verifyArtifact,
  getCompatProfile: (probe) => probe.compat ?? compatProfile(resolveConfig()),
  classifyError,
};

if (!defaultToolDriverRegistry.has(COLAB_COMPUTE_DRIVER_ID)) {
  defaultToolDriverRegistry.register(colabComputeToolDriver);
}
