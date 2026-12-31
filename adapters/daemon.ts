import "../platform/drivers/index.js";
import "../domains/video/src/drivers/index.js";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { VideoWorkspace } from "../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../domains/video/src/video-code/renderer.js";
import { loadProjectEnv, loadRootPluginRegistry } from "../platform/config/index.js";
import { PluginRegistryConfigSchema } from "../platform/contracts/index.js";
import { createDefaultPlatformRuntime } from "./index.js";

function milliseconds(name: string, value: string, minimum: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < minimum || number > 2_147_483_647) {
    throw new Error(`--${name} must be an integer from ${minimum} to 2147483647`);
  }
  return number;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "repo-root": { type: "string" },
      "data-root": { type: "string" },
      "plugins-config": { type: "string" },
      "idle-timeout-ms": { type: "string", default: "30000" },
      "poll-interval-ms": { type: "string", default: "250" },
    },
  });
  if (!values["repo-root"]?.trim() || !values["data-root"]?.trim()) {
    throw new Error("Both --repo-root and --data-root are required");
  }
  const repoRoot = path.resolve(values["repo-root"]);
  const dataRoot = path.resolve(values["data-root"]);
  const configuredPath = values["plugins-config"]?.trim();
  const configPath = configuredPath
    ? path.resolve(configuredPath)
    : path.join(repoRoot, "resources/registry/agentforge.resources.json");
  const idleTimeoutMs = milliseconds("idle-timeout-ms", values["idle-timeout-ms"], 0);
  const pollIntervalMs = milliseconds("poll-interval-ms", values["poll-interval-ms"], 1);

  loadProjectEnv(repoRoot);
  if (configuredPath || fs.existsSync(configPath)) {
    loadRootPluginRegistry(repoRoot, { configPath, hydrateContext: true });
  }
  const videoWorkspace = new VideoWorkspace(dataRoot, { repoRoot });
  const runtime = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot,
    videoWorkspace,
    renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
    qcVerifier: new QcVerifier(videoWorkspace),
    pluginsConfigPath: configPath,
    getPluginRegistryConfig: () =>
      loadRootPluginRegistry(repoRoot, {
        configPath,
        defaultConfig: configuredPath ? undefined : () => PluginRegistryConfigSchema.parse({}),
        hydrateContext: false,
      }).config,
  });
  const shutdown = new AbortController();
  const requestShutdown = () => shutdown.abort();
  process.on("SIGINT", requestShutdown);
  process.on("SIGTERM", requestShutdown);
  try {
    const { started } = runtime.coordinator.startBackgroundLoop({ idleTimeoutMs, pollIntervalMs });
    if (!started) return;
    // The coordinator releases its singleton lease when the background loop idles out.
    while (
      !shutdown.signal.aborted &&
      runtime.store.getCoordinatorLease()?.ownerId === runtime.coordinator.ownerId
    ) {
      await delay(pollIntervalMs, undefined, { signal: shutdown.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
    }
  } finally {
    try {
      await runtime.close();
    } finally {
      process.off("SIGINT", requestShutdown);
      process.off("SIGTERM", requestShutdown);
    }
  }
}

if (
  import.meta.main ??
  (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
