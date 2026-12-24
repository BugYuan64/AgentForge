import type { RoleExecutorRegistry } from "../../../../platform/workers/executorPlugin.js";
import {
  type PreflightCheckReport,
  type PreflightTargetResult,
  type PreflightTargetStatus,
  runPreflightCheck as runPlatformPreflightCheck,
} from "../../../../platform/workers/preflight.js";
import { listAvailableTtsVoices } from "../shared/audio.js";
import { loadOrCreatePluginRegistry } from "../shared/pluginRegistry.js";

export type { PreflightCheckReport, PreflightTargetResult, PreflightTargetStatus };

export async function runPreflightCheck(options: {
  repoRoot: string;
  pluginsConfigPath?: string;
  targets?: string[];
  codexHome?: string;
  probeMode?: "fast" | "live";
  liveProbeTimeoutMs?: number;
  executorRegistry?: RoleExecutorRegistry;
}): Promise<PreflightCheckReport<ReturnType<typeof listAvailableTtsVoices>>> {
  return runPlatformPreflightCheck({
    ...options,
    loadConfig: (repoRoot, pluginsConfigPath) =>
      loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath, { skipProbes: true }).config,
    getTtsVoices: (config) => listAvailableTtsVoices(config),
  });
}
