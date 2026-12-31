import path from "node:path";
import type {
  DomainAdapter,
  DomainWorkspaceHandler,
  GameEngineDescriptor,
} from "../contracts/index.js";
import { ArtifactRegistry } from "../core/artifactRegistry.js";
import { CheckRegistry } from "../core/checkRegistry.js";
import { PlatformStore } from "../core/store.js";
import { WorkspaceRegistry } from "../core/workspaceRegistry.js";
import { AdapterRegistry } from "./adapterRegistry.js";
import { type CliWorkerCommandResolver, createCliWorkerExecutor } from "./cliWorkerExecutor.js";
import { PlatformCoordinator } from "./coordinator.js";
import { PlanService } from "./planService.js";
import { ResourceClaimManager } from "./resourceClaims.js";
import { type ProviderEnabledResolver, ResourceSetRegistry } from "./resourceSetRegistry.js";
import type { ExternalWorkerExecutor } from "./taskRunner.js";
import {
  type GateOptionResolver,
  type GateSelectionValidator,
  WorkflowNodeRegistry,
} from "./workflowNodeRegistry.js";

export * from "./adapterRegistry.js";
export * from "./bundleBuilder.js";
export * from "./cliWorkerExecutor.js";
export * from "./coordinator.js";
export * from "./expertDispatch.js";
export * from "./planService.js";
export * from "./resourceClaims.js";
export * from "./resourceSetRegistry.js";
export * from "./scheduler.js";
export * from "./taskRunner.js";
export * from "./visualReview.js";
export * from "./workflowNodeRegistry.js";

export interface PlatformRuntime {
  repoRoot: string;
  dataRoot: string;
  store: PlatformStore;
  artifacts: ArtifactRegistry;
  checks: CheckRegistry;
  workspaces: WorkspaceRegistry;
  adapters: AdapterRegistry;
  claims: ResourceClaimManager;
  resourceSets: ResourceSetRegistry;
  workflowNodes: WorkflowNodeRegistry;
  listGameEngines(): GameEngineDescriptor[];
  planService: PlanService;
  coordinator: PlatformCoordinator;
  close(): Promise<void>;
}

export function createPlatformRuntime(options: {
  repoRoot: string;
  dataRoot: string;
  adapters?: DomainAdapter[];
  workspaceHandlers?: DomainWorkspaceHandler[];
  workerExecutor?: ExternalWorkerExecutor;
  resolveWorkerCommand?: CliWorkerCommandResolver;
  executorLimits?: Record<string, number>;
  resourceSets?: import("../contracts/index.js").ResourceSet[];
  resolveProviderEnabled?: ProviderEnabledResolver;
  workflowNodes?: WorkflowNodeRegistry;
  listGameEngines?: () => GameEngineDescriptor[];
  resolveGateOptions?: GateOptionResolver;
  validateGateSelection?: GateSelectionValidator;
  ownerId?: string;
  daemonScriptPath?: string;
  pluginsConfigPath?: string;
}): PlatformRuntime {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot);
  const store = new PlatformStore(dataRoot);
  try {
    const artifacts = new ArtifactRegistry(store);
    const checks = new CheckRegistry(store);
    const workspaces = new WorkspaceRegistry(store);
    const adapters = new AdapterRegistry();
    const claims = new ResourceClaimManager(store);
    const resourceSets = new ResourceSetRegistry(
      (provider) => (provider.adapterId ? adapters.get(provider.adapterId) : undefined),
      [],
      options.resolveProviderEnabled,
    );
    for (const set of options.resourceSets ?? []) resourceSets.register(set);
    const workflowNodes = options.workflowNodes ?? new WorkflowNodeRegistry({ repoRoot, dataRoot });
    const planService = new PlanService(store, {
      workflowNodes,
      validateGateSelection: options.validateGateSelection,
    });
    for (const handler of options.workspaceHandlers ?? []) workspaces.register(handler);
    for (const adapter of options.adapters ?? []) adapters.register(adapter);
    for (const [id, limit] of Object.entries(options.executorLimits ?? {}))
      claims.setExecutorLimit(id, limit);
    const coordinator = new PlatformCoordinator({
      repoRoot,
      store,
      artifacts,
      checks,
      workspaces,
      adapters,
      claims,
      resourceSets,
      workflowNodes,
      resolveGateOptions: options.resolveGateOptions,
      planService,
      workerExecutor:
        options.workerExecutor ??
        createCliWorkerExecutor({ store, resolveCommand: options.resolveWorkerCommand }),
      daemonScriptPath: options.daemonScriptPath,
      pluginsConfigPath: options.pluginsConfigPath,
      ownerId: options.ownerId,
    });
    let closePromise: Promise<void> | undefined;
    return {
      repoRoot,
      dataRoot,
      store,
      artifacts,
      checks,
      workspaces,
      adapters,
      claims,
      resourceSets,
      workflowNodes,
      listGameEngines: options.listGameEngines ?? (() => []),
      planService,
      coordinator,
      close() {
        closePromise ??= coordinator.stop().finally(() => store.close());
        return closePromise;
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
