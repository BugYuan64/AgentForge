import type {
  DomainSliceLoadResult,
  loadRootPluginRegistry,
} from "../../../../../platform/config/registryKernel.js";
import { CreationProjectSchema } from "../../../../../platform/contracts/index.js";
import type { ProjectRootRegistry } from "../../../../../platform/core/projectRoots.js";
import type { PlatformStore } from "../../../../../platform/core/store.js";
import type {
  ResourceCardProbeSummary,
  ResourceCardSummary,
} from "../../../../../platform/resources/resourceCard.js";
import type { createFailedRunVerifier } from "../../../../../platform/roles/index.js";
import type { PersistedWorkerJobManager } from "../../../../../platform/roles/shared/asyncJobs.js";
import type { WebH5GameDomainAdapter } from "../../engines/webH5/webH5Adapter.js";
import type { GameDomainAdapter, GodotProbeOptions } from "../../gameAdapter.js";

export type GameEngineId = "godot4" | "web_h5";

export interface GameServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
  probeOptions?: GodotProbeOptions;
}

export interface GameToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

export type GameHandlerFn = (args: Record<string, unknown>) => Promise<GameToolOutcome>;

export interface AsyncGameRoleJobHooks {
  jobId: string;
  signal: AbortSignal;
  updatePid: (pid: number | undefined) => void;
  touchActivity: () => void;
}

export interface GameResourceCardContext {
  config: ReturnType<typeof loadRootPluginRegistry>["config"];
  probesByKey: Map<string, ResourceCardProbeSummary>;
}

export interface GameHandlerContext {
  options: GameServerOptions;
  repoRoot: string;
  dataRoot: string;
  configPath: string;
  defaultFallbackConfigPath: string;
  explicitCustomConfigPath?: string;
  rootConfigPath: string;
  skillsRoots: string[];
  store: PlatformStore;
  roleJobManager: PersistedWorkerJobManager;
  projectRoots: ProjectRootRegistry;
  loadGameRegistry: () => DomainSliceLoadResult;
  makeGameFailedRunVerifier: (
    projectId: string,
    gameDir?: string,
  ) => ReturnType<typeof createFailedRunVerifier>;
  enqueueAsyncGameRoleJob: (
    role: string,
    projectId: string,
    executorId: string | undefined,
    runner: (hooks: AsyncGameRoleJobHooks) => Promise<unknown>,
    workspaceRoot?: string,
  ) => GameToolOutcome;
  resolveGodotProjectRoot: (
    toolName: string,
    projectId: string,
    workspaceId: string,
    args: Record<string, unknown>,
    registerIfExplicit?: boolean,
  ) => string;
  effectiveProbeOptions: () => GodotProbeOptions;
  makeAdapter: () => GameDomainAdapter;
  makeWebH5Adapter: () => WebH5GameDomainAdapter;
  loadGameResourceCardContext: (
    probe?: ReturnType<GameDomainAdapter["probe"]>,
  ) => GameResourceCardContext | undefined;
  loadGameResourceCards: (probe?: ReturnType<GameDomainAdapter["probe"]>) => ResourceCardSummary[];
  bypassOpt: () => boolean;
  ensureGameEnabled: () => void;
  ensureEngineEnabled: (engineId: GameEngineId) => void;
  detectWorkspaceEngine: (projectRoot: string, explicitEngineId?: unknown) => GameEngineId;
}

export function makeProjectRecord(projectId: string, name?: string) {
  const now = new Date().toISOString();
  return CreationProjectSchema.parse({
    id: projectId,
    name: name ?? projectId,
    goal: "Multi-engine game project",
    workspaceKinds: ["game"],
    createdAt: now,
    updatedAt: now,
  });
}
