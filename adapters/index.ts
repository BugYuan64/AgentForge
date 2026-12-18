import path from "node:path";
import {
  type CliWorkerCommandResolver,
  createPlatformRuntime,
  type ExternalWorkerExecutor,
  type PlatformRuntime,
} from "../platform/orchestration/index.js";
import { seedBuiltInPlanTemplates } from "../platform/orchestration/planTemplates.js";
import type { QcVerifier } from "../video/core/qc.js";
import type { VideoRenderer } from "../video/core/renderer.js";
import type { VideoWorkspace } from "../video/core/workspace.js";
import { GameDomainAdapter, type GodotProbeOptions } from "./game/gameAdapter.js";
import { gameResourceSets } from "./game/gameProviders.js";
import { GameDomainWorkspaceHandler } from "./game/gameWorkspace.js";
import { ModelingDomainAdapter } from "./modeling/modelingAdapter.js";
import { modelingResourceSets } from "./modeling/modelingProviders.js";
import { ModelingDomainWorkspaceHandler } from "./modeling/modelingWorkspace.js";
import { VideoDomainAdapter } from "./video/videoAdapter.js";
import { videoResourceSets } from "./video/videoProviders.js";
import { VideoDomainWorkspaceHandler } from "./video/videoWorkspace.js";

export * from "./game/gameAdapter.js";
export * from "./game/gameProviders.js";
export { GameDomainWorkspaceHandler } from "./game/gameWorkspace.js";
export * from "./modeling/modelingAdapter.js";
export * from "./modeling/modelingProviders.js";
export * from "./modeling/modelingWorkspace.js";
export * from "./video/videoAdapter.js";
export * from "./video/videoProviders.js";
export * from "./video/videoWorkspace.js";

export function createDefaultPlatformRuntime(options: {
  repoRoot: string;
  dataRoot: string;
  videoWorkspace: VideoWorkspace;
  renderer: VideoRenderer;
  qcVerifier: QcVerifier;
  godotProbeOptions?: GodotProbeOptions;
  workerExecutor?: ExternalWorkerExecutor;
  resolveWorkerCommand?: CliWorkerCommandResolver;
  executorLimits?: Record<string, number>;
  ownerId?: string;
}): PlatformRuntime {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot);
  const { videoWorkspace, renderer, qcVerifier } = options;
  const runtime = createPlatformRuntime({
    repoRoot,
    dataRoot,
    workspaceHandlers: [
      new VideoDomainWorkspaceHandler(videoWorkspace, repoRoot),
      new ModelingDomainWorkspaceHandler(dataRoot),
      new GameDomainWorkspaceHandler(dataRoot),
    ],
    adapters: [
      new VideoDomainAdapter({ repoRoot, dataRoot, videoWorkspace, renderer, qcVerifier }),
      new ModelingDomainAdapter({ repoRoot, dataRoot }),
      new GameDomainAdapter({ repoRoot, dataRoot, probeOptions: options.godotProbeOptions }),
    ],
    daemonScriptPath: path.resolve(repoRoot, "adapters/daemon.ts"),
    resourceSets: [...modelingResourceSets(), ...videoResourceSets(), ...gameResourceSets()],
    workerExecutor: options.workerExecutor,
    resolveWorkerCommand: options.resolveWorkerCommand,
    executorLimits: options.executorLimits,
    ownerId: options.ownerId,
  });
  seedBuiltInPlanTemplates(runtime.store);
  return runtime;
}
