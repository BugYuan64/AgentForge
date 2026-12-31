import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sha256Buffer } from "../../../platform/core/hash.js";
import { sharedFetch } from "../../../platform/core/httpResilience.js";
import { atomicWritePlatformFile } from "../../../platform/core/paths.js";
import { COLAB_COMPUTE_DRIVER_ID } from "../../../platform/drivers/colabComputeDriver.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
  type ToolInvokeRequest,
  type ToolInvokeResult,
} from "../../../platform/plugins/toolDriver.js";
import {
  type ComputeBackendAdapterPlugin,
  type ComputeBackendDefinition,
  type ComputeSession,
  type ComputeSessionAcquireOptions,
  RESOURCE_CATEGORY_TAGS,
  type ResolvedComputeMount,
  type ResourceAdapterPlugin,
  type ResourcePoolEntry,
  type ServiceBlueprint,
} from "../../../platform/resources/contracts.js";

function toComputeDriverSlot(
  backendId: string,
  def: Pick<ResourcePoolEntry, "enabled" | "binding" | "config">,
): ToolDriverSlotConfig {
  const b = def.binding;
  return {
    id: backendId,
    enabled: def.enabled,
    url: b.kind === "http_api" ? b.endpointUrl : undefined,
    env: "env" in b ? b.env : undefined,
    passEnv: "passEnv" in b ? b.passEnv : undefined,
    config: {
      ...def.config,
      ...(b.kind === "http_api" && b.apiKeyEnv ? { apiKeyEnv: b.apiKeyEnv } : {}),
      ...(b.kind === "http_api" && b.baseUrlEnv ? { baseUrlEnv: b.baseUrlEnv } : {}),
    },
  };
}

const colabBackend: ComputeBackendAdapterPlugin = {
  adapterId: "colab_http_api",
  name: "Google Colab HTTP API Compute Adapter",
  bindingKind: "http_api",
  canonicalTags: [
    RESOURCE_CATEGORY_TAGS.compute_backend,
    "transport:http_api",
    "capability:remote_gpu",
    "governance:requires_oauth",
  ],
  supportedModes: ["batch_job", "http_service"],
  supportedMountKinds: ["gdrive", "s3_bucket", "hf_cache"],
  allowedInstanceTagPrefixes: ["domain:", "capability:", "governance:"],
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "3d-blender-modeling" }],
  validateConfig(config) {
    for (const [key, value] of Object.entries(config)) {
      if (
        /^(token|accessToken|apiKey|secret|password|credential)$/i.test(key) &&
        typeof value === "string" &&
        value.length > 0
      ) {
        throw new Error("Colab credentials must be configured through environment variable names.");
      }
    }

    const { maxRuntimeSec, idleShutdownSec } = config;
    if (
      maxRuntimeSec !== undefined &&
      (typeof maxRuntimeSec !== "number" ||
        !Number.isInteger(maxRuntimeSec) ||
        maxRuntimeSec < 60 ||
        maxRuntimeSec > 14400)
    ) {
      throw new Error("maxRuntimeSec must be an integer between 60 and 14400.");
    }
    if (
      idleShutdownSec !== undefined &&
      (typeof idleShutdownSec !== "number" ||
        !Number.isInteger(idleShutdownSec) ||
        idleShutdownSec < 60 ||
        idleShutdownSec > 3600)
    ) {
      throw new Error("idleShutdownSec must be an integer between 60 and 3600.");
    }
  },
  probe(backendId, def, ctx) {
    return defaultToolDriverRegistry.probe(
      COLAB_COMPUTE_DRIVER_ID,
      toComputeDriverSlot(backendId, def),
      ctx,
    );
  },
  invoke(backendId, def, req) {
    return defaultToolDriverRegistry.invoke(
      COLAB_COMPUTE_DRIVER_ID,
      toComputeDriverSlot(backendId, def),
      req,
    );
  },
  async acquireSession(backendId, def, opts) {
    return acquireColabSession(backendId, def, opts);
  },
  verifyArtifact(input) {
    return (
      defaultToolDriverRegistry.get(COLAB_COMPUTE_DRIVER_ID)?.verifyArtifact?.(input) ?? {
        ok: false,
        blockingIssues: ["Layer-2A driver not loaded."],
        warnings: [],
      }
    );
  },
};

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return active.length > 0 ? AbortSignal.any(active) : undefined;
}

function serviceHealthUrl(baseUrl: string, healthPath: string): string {
  const suffix = healthPath?.trim().replace(/^\/+/, "") || "health";
  return baseUrl.replace(/\/+$/, "") + "/" + suffix;
}

function serviceBootstrapCode(
  mounts: ResolvedComputeMount[],
  bootstrap?: ServiceBlueprint["bootstrap"],
): string {
  if (bootstrap && !bootstrap.script?.trim() && !bootstrap.command?.trim()) {
    throw new Error("Colab service bootstrap requires a Python script or shell command.");
  }
  for (const { kind, source, envRef, targetPath } of mounts) {
    if (
      !targetPath.startsWith("/") ||
      path.posix.normalize(targetPath) === "/" ||
      targetPath.includes("\\") ||
      targetPath.includes("\0") ||
      targetPath.split("/").includes("..")
    ) {
      throw new Error("Colab mounts require an absolute, non-root runtime target path.");
    }
    if (
      kind === "s3_bucket" &&
      (!/^(?:s3:\/\/)?[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/?$/.test(source) ||
        (envRef !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envRef)))
    )
      throw new Error(
        "An S3 mount requires a bucket name and an optional environment variable name.",
      );
  }
  const payload = JSON.stringify({
    mounts,
    script: bootstrap?.script,
    command: bootstrap?.command,
  });
  return (
    `import json, os, pathlib, re, shutil, subprocess, sys
settings = json.loads(` +
    JSON.stringify(payload) +
    `)
for mount in settings["mounts"]:
    target = pathlib.Path(mount["targetPath"])
    kind = mount["kind"]
    if kind == "gdrive" and not os.path.exists(target):
        from google.colab import drive
        source = pathlib.Path(mount["source"])
        root = pathlib.Path("/content/drive") if source.is_absolute() else target
        root.parent.mkdir(parents=True, exist_ok=True)
        if not os.path.ismount(root):
            drive.mount(str(root))
        if source.is_absolute() and source != target:
            if not os.path.exists(source):
                raise RuntimeError("Google Drive source is unavailable after mounting.")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.symlink_to(source, target_is_directory=True)
        if not os.path.exists(target):
            raise RuntimeError("Google Drive mount path is unavailable.")
    elif kind == "hf_cache":
        hub = target / "hub"
        hub.mkdir(parents=True, exist_ok=True)
        os.environ.update(HF_HOME=str(target), HUGGINGFACE_HUB_CACHE=str(hub))
    elif kind == "s3_bucket":
        bucket = mount["source"]
        if mount.get("envRef"):
            bucket = os.environ.get(mount["envRef"], bucket)
        bucket = bucket.removeprefix("s3://").rstrip("/")
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket):
            raise RuntimeError("Invalid S3 bucket name in the runtime environment.")
        target.mkdir(parents=True, exist_ok=True)
        if not os.path.ismount(target):
            mount_s3 = shutil.which("mount-s3")
            if not mount_s3:
                raise RuntimeError("Install Mountpoint for Amazon S3 and configure runtime AWS credentials.")
            result = subprocess.run([mount_s3, "--read-only", bucket, str(target)],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if result.returncode:
                raise RuntimeError("Read-only S3 mount failed. Check runtime AWS permissions.")
        os.environ.update(S3_BUCKET=bucket, S3_MOUNT_PATH=str(target), S3_READ_ONLY="1")
    elif kind != "gdrive":
        raise RuntimeError("Unsupported Colab mount kind.")

def launch(argv):
    subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)

if settings.get("script"):
    launch([sys.executable, "-c", settings["script"]])
if settings.get("command"):
    launch(["/bin/sh", "-c", settings["command"]])
`
  );
}

async function copyVerifiedLocalFile(source: string, destination: string, signal?: AbortSignal) {
  const bytes = await readFile(source, { signal });
  const sha256 = sha256Buffer(bytes);
  signal?.throwIfAborted();
  if (source !== destination) {
    atomicWritePlatformFile(path.dirname(destination), destination, bytes);
    if (sha256Buffer(await readFile(destination, { signal })) !== sha256) {
      throw new Error("Local file transfer failed SHA-256 verification.");
    }
  }
  return { bytes: bytes.length, sha256 };
}

const localBackend: ComputeBackendAdapterPlugin = {
  adapterId: "local_host",
  name: "Local Host Compute",
  bindingKind: "binary",
  canonicalTags: [RESOURCE_CATEGORY_TAGS.compute_backend, "transport:local", "domain:shared"],
  supportedModes: ["local_process", "http_service", "batch_job"],
  supportedMountKinds: ["local_dir"],
  licenseBoundary: "standard",
  probe(backendId, def) {
    return def.enabled
      ? {
          toolId: backendId,
          available: true,
          status: "ready",
          detail: "Local host compute backend is ready.",
        }
      : {
          toolId: backendId,
          available: false,
          status: "disabled",
          detail: "Local host compute backend is disabled.",
        };
  },
  async acquireSession(backendId, def, opts) {
    if (!def.enabled) throw new Error("Local host compute backend is disabled.");
    const cwd = opts.cwd ?? opts.repoRoot;
    const transfer = (source: string, destination: string, signal?: AbortSignal) =>
      copyVerifiedLocalFile(
        path.resolve(cwd, source),
        path.resolve(cwd, destination),
        combineSignals(opts.signal, signal),
      );
    const unsupported = async (): Promise<ToolInvokeResult> => ({
      ok: false,
      error: "The local host compute session does not support remote exec or driver actions.",
    });
    return {
      backendId,
      modes: def.supportedModes,
      leaseKey: opts.leaseKey,
      async ensureService(blueprint, signal) {
        const baseUrl =
          nonemptyString(def.config.httpBaseUrl) ?? `http://127.0.0.1:${blueprint.port}`;
        const sessionSignal = combineSignals(opts.signal, signal);
        sessionSignal?.throwIfAborted();
        if (def.config.probeHealth === true) {
          const healthSignal = combineSignals(
            sessionSignal,
            AbortSignal.timeout(opts.timeoutMs ?? 5000),
          );
          const response = await sharedFetch(serviceHealthUrl(baseUrl, blueprint.healthPath), {
            redirect: "error",
            signal: healthSignal,
          });
          await response.body?.cancel().catch(() => undefined);
          if (!response.ok)
            throw new Error(`Local service health check returned HTTP ${response.status}.`);
        }
        return { baseUrl };
      },
      uploadFile: transfer,
      downloadFile: transfer,
      exec: unsupported,
      invokeAction: unsupported,
      release: async () => ({ ok: true }),
    };
  },
};

function acquireColabSession(
  backendId: string,
  def: ComputeBackendDefinition,
  opts: ComputeSessionAcquireOptions,
): ComputeSession {
  if (!def.enabled) throw new Error("Colab compute backend is disabled.");
  const slot = toComputeDriverSlot(backendId, def);
  const env = opts.env ?? process.env;
  const readEnv = (configKey: string, defaultName: string) =>
    nonemptyString(env[nonemptyString(def.config[configKey]) ?? defaultName]);
  const configuredJupyterUrl =
    nonemptyString(def.config.jupyterUrl) ?? readEnv("jupyterUrlEnv", "COLAB_JUPYTER_URL");
  const configuredProxyToken = readEnv("proxyTokenEnv", "COLAB_RUNTIME_PROXY_TOKEN");
  let jupyterUrl = configuredJupyterUrl;
  let proxyToken = configuredProxyToken;
  let runtimeId =
    nonemptyString(def.config.runtimeId) ?? readEnv("runtimeIdEnv", "COLAB_RUNTIME_ID");
  let runtimeProxyUrl: string | undefined;
  let serviceRuntime: Promise<void> | undefined;
  const serviceSetups = new Map<
    string,
    Promise<Awaited<ReturnType<NonNullable<ComputeSession["ensureService"]>>>>
  >();
  const ownedRuntimes = new Map<string, { env: NodeJS.ProcessEnv; proxyToken?: string }>();
  const pendingCreates = new Set<Promise<ToolInvokeResult>>();
  let releasePromise: ReturnType<ComputeSession["release"]> | undefined;

  const invokeDriver = (req: ToolInvokeRequest) =>
    defaultToolDriverRegistry.invoke(COLAB_COMPUTE_DRIVER_ID, slot, {
      ...req,
      repoRoot: req.repoRoot ?? opts.repoRoot,
      cwd: req.cwd ?? opts.cwd,
      env: req.env ?? env,
      timeoutMs: req.timeoutMs ?? opts.timeoutMs,
    });

  function captureConnection(data: Record<string, unknown> | undefined) {
    const info = asRecord(data?.connectionInfo);
    jupyterUrl = nonemptyString(info?.url) ?? nonemptyString(data?.jupyterUrl) ?? jupyterUrl;
    proxyToken = nonemptyString(info?.token) ?? nonemptyString(data?.proxyToken) ?? proxyToken;
    runtimeProxyUrl =
      nonemptyString(data?.serviceBaseUrl) ??
      nonemptyString(data?.runtimeProxyUrl) ??
      nonemptyString(info?.serviceBaseUrl) ??
      nonemptyString(info?.proxyUrl) ??
      runtimeProxyUrl;
  }

  function redact(message: string, runtimeEnv = env, runtimeToken = proxyToken) {
    const oauthName = nonemptyString(slot.config?.apiKeyEnv) ?? "COLAB_ACCESS_TOKEN";
    const secrets = [runtimeToken, configuredProxyToken, runtimeEnv[oauthName]?.trim()].filter(
      (secret): secret is string => Boolean(secret),
    );
    return secrets
      .sort((a, b) => b.length - a.length)
      .reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), message);
  }

  async function invokeAction(req: ToolInvokeRequest): Promise<ToolInvokeResult> {
    if (releasePromise) return { ok: false, error: "The Colab compute session has been released." };
    const requestedRuntimeId =
      nonemptyString(req.args?.runtimeId) ?? nonemptyString(req.args?.runtimeName) ?? runtimeId;
    const usesCurrentRuntime = requestedRuntimeId === runtimeId;
    const args = {
      ...(requestedRuntimeId ? { runtimeId: requestedRuntimeId } : {}),
      ...(usesCurrentRuntime && jupyterUrl ? { jupyterUrl } : {}),
      ...(usesCurrentRuntime && proxyToken ? { proxyToken } : {}),
      ...req.args,
    };
    const pending = invokeDriver({
      ...req,
      args,
      signal: combineSignals(opts.signal, req.signal),
    }).then((result) => {
      if (!result.ok) return result;
      if (req.action === "create_runtime") {
        const id =
          nonemptyString(result.data?.runtimeId) ?? nonemptyString(result.data?.runtimeName);
        if (id) {
          runtimeId = id;
          jupyterUrl = undefined;
          proxyToken = configuredProxyToken;
          runtimeProxyUrl = undefined;
          captureConnection(result.data);
          ownedRuntimes.set(id, { env: req.env ?? env, proxyToken });
        }
      } else if (req.action === "get_runtime" && requestedRuntimeId === runtimeId) {
        captureConnection(result.data);
        const ownedRuntime = runtimeId && ownedRuntimes.get(runtimeId);
        if (ownedRuntime) ownedRuntime.proxyToken = proxyToken;
      } else if (req.action === "delete_runtime") {
        if (requestedRuntimeId) ownedRuntimes.delete(requestedRuntimeId);
        if (requestedRuntimeId && requestedRuntimeId === runtimeId) {
          runtimeId = undefined;
          jupyterUrl = configuredJupyterUrl;
          proxyToken = configuredProxyToken;
          runtimeProxyUrl = undefined;
        }
      }
      return result;
    });
    if (req.action !== "create_runtime") return pending;
    pendingCreates.add(pending);
    try {
      return await pending;
    } finally {
      pendingCreates.delete(pending);
    }
  }

  async function refreshConnection(signal?: AbortSignal) {
    if (!runtimeId) return;
    const result = await invokeAction({ action: "get_runtime", signal });
    if (!result.ok)
      throw new Error(redact(result.error ?? "Could not fetch Colab runtime credentials."));
  }

  async function transfer(
    action: "upload_file" | "download_file",
    localPath: string,
    remotePath: string,
    signal?: AbortSignal,
  ) {
    if (!jupyterUrl || !proxyToken) await refreshConnection(signal);
    if (!jupyterUrl || !proxyToken) {
      throw new Error(
        "Colab file transfer requires runtime credentials. Create a runtime or configure the Jupyter URL and proxy token environment variables.",
      );
    }
    const result = await invokeAction({ action, args: { localPath, remotePath }, signal });
    if (!result.ok) throw new Error(redact(result.error ?? "Colab file transfer failed."));
    const { bytes, sha256 } = result.data ?? {};
    if (typeof bytes !== "number" || typeof sha256 !== "string") {
      throw new Error("The Colab driver returned no file transfer verification receipt.");
    }
    return { bytes, sha256 };
  }

  async function exec(
    { code, timeoutSec, args }: Parameters<NonNullable<ComputeSession["exec"]>>[0],
    signal?: AbortSignal,
  ) {
    if (runtimeId && (!jupyterUrl || !proxyToken)) await refreshConnection(signal);
    return invokeAction({ action: "exec_job", args: { ...args, code, timeoutSec }, signal });
  }

  async function ensureService(blueprint: ServiceBlueprint, signal?: AbortSignal) {
    const startupMs = (blueprint.startupTimeoutSec ?? 120) * 1000;
    const startupSignal = combineSignals(opts.signal, signal, AbortSignal.timeout(startupMs))!;
    const configuredUrl =
      nonemptyString(def.config.serviceBaseUrl) ??
      nonemptyString(def.config.runtimeProxyUrl) ??
      readEnv("serviceBaseUrlEnv", "COLAB_SERVICE_BASE_URL");
    if (!configuredUrl && !runtimeProxyUrl && !runtimeId) {
      serviceRuntime ??= (async () => {
        const created = await invokeAction({ action: "create_runtime", signal: startupSignal });
        if (!created.ok || !runtimeId) {
          throw new Error(redact(created.error ?? "Could not create a Colab service runtime."));
        }
        await refreshConnection(startupSignal);
      })().finally(() => {
        serviceRuntime = undefined;
      });
    }
    if (serviceRuntime) await serviceRuntime;
    else if (!configuredUrl && !runtimeProxyUrl) await refreshConnection(startupSignal);
    startupSignal.throwIfAborted();
    const baseUrl = configuredUrl ?? runtimeProxyUrl;
    if (!baseUrl) {
      throw new Error(
        `No Colab proxy endpoint is configured for service '${blueprint.serviceId}'. Set serviceBaseUrl or provide a runtime service proxy URL.`,
      );
    }
    const headers = proxyToken ? { "X-Colab-Runtime-Proxy-Token": proxyToken } : undefined;
    const mounts = [
      ...new Map(
        [...(opts.mounts ?? []), ...(blueprint.mounts ?? [])].map((mount) => [mount.slot, mount]),
      ).values(),
    ];
    const isHealthy = async () => {
      try {
        const response = await sharedFetch(serviceHealthUrl(baseUrl, blueprint.healthPath), {
          headers,
          redirect: "error",
          signal: combineSignals(startupSignal, AbortSignal.timeout(5000)),
        });
        await response.body?.cancel().catch(() => undefined);
        return response.ok;
      } catch {
        startupSignal.throwIfAborted();
        return false;
      }
    };
    const bootstrap = blueprint.bootstrap && !(await isHealthy()) ? blueprint.bootstrap : undefined;
    if (mounts.length || bootstrap) {
      const result = await exec({ code: serviceBootstrapCode(mounts, bootstrap) }, startupSignal);
      if (!result.ok) throw new Error(redact(result.error ?? "Colab service bootstrap failed."));
    }
    if (bootstrap) {
      while (!(await isHealthy())) await delay(500, undefined, { signal: startupSignal });
    }
    return { baseUrl, ...(headers ? { headers } : {}) };
  }

  return {
    backendId,
    modes: def.supportedModes,
    leaseKey: opts.leaseKey,
    invokeAction,
    exec,
    uploadFile: (localPath, remotePath, signal) =>
      transfer("upload_file", localPath, remotePath, signal),
    downloadFile: (remotePath, localPath, signal) =>
      transfer("download_file", localPath, remotePath, signal),
    async ensureService(blueprint, signal) {
      if (releasePromise) throw new Error("The Colab compute session has been released.");
      combineSignals(opts.signal, signal)?.throwIfAborted();
      let setup = serviceSetups.get(blueprint.serviceId);
      if (!setup) {
        setup = ensureService(blueprint, signal).finally(() =>
          serviceSetups.delete(blueprint.serviceId),
        );
        serviceSetups.set(blueprint.serviceId, setup);
      }
      const endpoint = await setup;
      combineSignals(opts.signal, signal)?.throwIfAborted();
      return endpoint;
    },
    release() {
      releasePromise ??= (async () => {
        await Promise.allSettled([...pendingCreates, ...serviceSetups.values()]);
        const warnings: string[] = [];
        for (const [id, runtime] of ownedRuntimes) {
          try {
            const result = await invokeDriver({
              action: "delete_runtime",
              args: { runtimeId: id },
              env: runtime.env,
              timeoutMs: 10_000,
            });
            if (!result.ok) throw new Error(result.error ?? "Colab runtime deletion failed.");
            ownedRuntimes.delete(id);
          } catch (error) {
            warnings.push(
              redact(
                error instanceof Error ? error.message : "Colab runtime deletion failed.",
                runtime.env,
                runtime.proxyToken,
              ),
            );
          }
        }
        return warnings.length > 0 ? { ok: false, warning: warnings.join(" | ") } : { ok: true };
      })();
      return releasePromise;
    },
  };
}

export const BUILTIN_COMPUTE_BACKENDS: readonly ComputeBackendAdapterPlugin[] = [
  localBackend,
  colabBackend,
];

export const COMPUTE_RESOURCE_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  {
    adapterId: colabBackend.adapterId,
    name: colabBackend.name,
    bindingKind: colabBackend.bindingKind,
    canonicalTags: colabBackend.canonicalTags,
    allowedInstanceTagPrefixes: colabBackend.allowedInstanceTagPrefixes,
    licenseBoundary: colabBackend.licenseBoundary,
    workerSkillRefs: colabBackend.workerSkillRefs,
    validateConfig: colabBackend.validateConfig,
    verifyArtifact: colabBackend.verifyArtifact,
    probe(entry, ctx) {
      return defaultToolDriverRegistry.probe(
        COLAB_COMPUTE_DRIVER_ID,
        toComputeDriverSlot(entry.id, entry),
        ctx,
      );
    },
    invoke(entry, req) {
      return defaultToolDriverRegistry.invoke(
        COLAB_COMPUTE_DRIVER_ID,
        toComputeDriverSlot(entry.id, entry),
        req,
      );
    },
  },
];
