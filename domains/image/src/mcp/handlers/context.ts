import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import type { loadDomainSliceRegistry } from "../../../../../platform/config/registryKernel.js";
import {
  isToolDisabled,
  ResourceFallbackExhaustedError,
} from "../../../../../platform/config/runtimeContext.js";
import {
  AssetPackPluginSchema,
  allImageProviders,
  type DiffusionProviderPlugin,
  EntityIdSchema,
  ToolchainPluginSchema,
} from "../../../../../platform/contracts/index.js";
import { resolveUserProjectDir } from "../../../../../platform/core/projectRoots.js";
import type { PlatformStore } from "../../../../../platform/core/store.js";
import { defaultRoleExecutorRegistry } from "../../../../../platform/executors/builtin/index.js";
import {
  defaultToolDriverRegistry,
  type ToolProbeReport,
} from "../../../../../platform/plugins/toolDriver.js";
import { pluginRegistryToUnifiedResources } from "../../../../../platform/resources/migration.js";
import { defaultResourcePluginRegistry } from "../../../../../platform/resources/registry.js";
import {
  buildCardInputFromAssetPack,
  buildCardInputFromExecutor,
  buildCardInputFromToolchain,
  buildCardInputFromUnifiedEntry,
  buildResourceCardDetail,
  buildResourceCardSummary,
  describeResourceFromConfig,
  type ResourceCardProbeSummary,
  type ResourceCardSummary,
} from "../../../../../platform/resources/resourceCard.js";
import {
  createFailedRunVerifier,
  defaultBrainGatePort,
} from "../../../../../platform/roles/index.js";
import {
  type PersistedWorkerJobManager,
  summarizeAsyncRoleJob,
} from "../../../../../platform/roles/shared/asyncJobs.js";
import {
  type buildRoleExecutionRoster,
  loadPlatformRoleSlotConfig,
} from "../../../../../platform/roles/shared/slotConfig.js";
import type { discoverDomainSkills } from "../../../../../platform/skills/loader.js";
import type { ImageDefaultsStore, ImageJobLedger } from "../../imageJobLedger.js";
import {
  type ImageProjectState,
  ImageWorkspace,
  loadImageRoleProvenance,
  recordImageRoleProvenance,
} from "../../imageWorkspace.js";
import {
  buildImageProviderCardInput,
  describeImageProviderCard,
  normalizeImageProviders,
  probeImageProviders,
} from "../../providers/imageGen.js";
import { nonempty } from "../schemas.js";

export interface ImageServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
}

export interface ImageToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

export type ImageHandler = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ImageToolOutcome>;

export type ImageRegistrySnapshot = ReturnType<typeof loadDomainSliceRegistry>;

export interface ImageRegistryOptions {
  readonly repoRoot: string;
  readonly domain: "image";
  readonly fallbackDomainConfigPath: string;
}

export const imageToolPools = ["mediaTools", "browserCapture"] as const;

export function resourceProbeSummary(
  probe: Omit<ToolProbeReport, "toolId">,
): ResourceCardProbeSummary {
  return {
    available: probe.available,
    status: probe.status,
    resolvedPath: probe.resolvedPath?.slice(0, 500),
    detail: probe.detail.slice(0, 400),
  };
}

export function reviewHasBlockingIssues(review: Record<string, unknown>): boolean {
  return (
    (Array.isArray(review.blockingIssues) && review.blockingIssues.length > 0) ||
    (Array.isArray(review.issues) && review.issues.some((issue) => issue?.severity === "blocking"))
  );
}

export function isTransientImageError(error: unknown): boolean {
  const isTransient = (message: string) =>
    !/AbortError|CONTENT_FILTERED|EEXIST/i.test(message) &&
    /\b(?:429|50[234])\b|rate[_\s-]?limit|timeout|fetch failed|econnreset|etimedout/i.test(message);
  if (error instanceof ResourceFallbackExhaustedError) {
    return (
      error.attemptedEnabled.length > 0 &&
      error.attemptedEnabled.every(({ error }) => isTransient(error))
    );
  }
  if (!(error instanceof Error)) return isTransient(String(error));
  const cause = error.cause;
  const code = "code" in error ? String(error.code) : "";
  return isTransient(
    [error.name, code, error.message, cause instanceof Error ? cause.message : ""].join(" "),
  );
}

// Machine QC only needs the snapshot and path when called with persist: false.
export class StagedImageQcWorkspace extends ImageWorkspace {
  constructor(
    workspace: ImageWorkspace,
    private readonly snapshot: ImageProjectState,
    private readonly stagedPath: string,
  ) {
    super(workspace.dataRoot, workspace.repoRoot);
  }

  override loadProject(): ImageProjectState {
    return this.snapshot;
  }

  override resolveAssetPath(): string {
    return this.stagedPath;
  }
}

export function configuredImageProviders(
  registry: ImageRegistrySnapshot,
): DiffusionProviderPlugin[] {
  return normalizeImageProviders(registry.config.pools.imageProviders ?? []);
}

export function imageToolSlots(registry: ImageRegistrySnapshot) {
  return imageToolPools.flatMap((pool) =>
    (registry.config.pools[pool] ?? []).map((slot) => ({ pool, slot })),
  );
}

export function imageToolCardInput(
  { pool, slot }: ReturnType<typeof imageToolSlots>[number],
  probe: ToolProbeReport,
) {
  const tool = ToolchainPluginSchema.parse({
    name: slot.id,
    category: pool === "browserCapture" ? "browser_runtime" : "media_processor",
    ...slot,
    enabled: slot.enabled && probe.status !== "disabled",
  });
  return {
    ...buildCardInputFromToolchain(pool, tool, resourceProbeSummary(probe)),
    compatProfile: probe.compat,
  };
}

export function probeImageAssetPack(repoRoot: string, pack: z.infer<typeof AssetPackPluginSchema>) {
  const resolvedPath = path.resolve(repoRoot, pack.rootPath);
  const enabled = pack.enabled && !isToolDisabled(pack.id);
  const available =
    enabled && fs.statSync(resolvedPath, { throwIfNoEntry: false })?.isDirectory() === true;
  return buildCardInputFromAssetPack(
    { ...pack, enabled },
    {
      available,
      status: enabled ? (available ? "ready" : "blocked") : "disabled",
      ...(available ? { resolvedPath: resolvedPath.slice(0, 500) } : {}),
      detail: available
        ? "Asset pack directory is available."
        : enabled
          ? "Asset pack directory is missing."
          : "Asset pack is disabled.",
    },
  );
}

export async function inspectImageResources(deps: {
  repoRoot: string;
  loadRegistry: () => ImageRegistrySnapshot;
}) {
  const { repoRoot, loadRegistry } = deps;
  const registry = loadRegistry();
  const providers = configuredImageProviders(registry);
  const providerProbes = probeImageProviders(providers);
  const toolSlots = imageToolSlots(registry);
  const subscriptions = registry.subscribedResources ?? [];
  const allEntries = subscriptions.map(({ entry }) => entry);
  const [toolProbes, resourcePoolProbes] = await Promise.all([
    Promise.all(
      toolSlots.map(({ slot }) => defaultToolDriverRegistry.probe(slot.id, slot, { repoRoot })),
    ),
    Promise.all(
      subscriptions.map(async ({ entry, effectiveTags, effectivelyEnabled }) => ({
        id: entry.id,
        adapterId: entry.adapterId,
        effectiveTags,
        effectivelyEnabled,
        probe: await defaultResourcePluginRegistry.probeEntry(entry, allEntries, { repoRoot }),
      })),
    ),
  ]);

  const cards = new Map<string, ResourceCardSummary>();
  const addCard = (input: Parameters<typeof buildResourceCardSummary>[0]) => {
    if (!cards.has(input.id)) cards.set(input.id, buildResourceCardSummary(input));
  };
  for (let index = 0; index < providers.length; index++) {
    addCard(buildImageProviderCardInput(providers[index]!, providerProbes[index]!));
  }
  for (let index = 0; index < toolSlots.length; index++) {
    addCard(imageToolCardInput(toolSlots[index]!, toolProbes[index]!));
  }
  for (const pack of registry.config.assetPacks) {
    addCard(probeImageAssetPack(repoRoot, AssetPackPluginSchema.parse(pack)));
  }
  subscriptions.forEach(({ entry, effectiveTags }, index) => {
    const { probe, effectivelyEnabled } = resourcePoolProbes[index]!;
    addCard(
      buildCardInputFromUnifiedEntry(
        { ...entry, enabled: effectivelyEnabled },
        effectiveTags,
        resourceProbeSummary(probe),
      ),
    );
  });

  return {
    sourceMode: registry.sourceMode,
    imageProviders: registry.config.pools.imageProviders ?? [],
    tools: toolSlots.map(({ slot }) => slot),
    providerProbes,
    toolProbes,
    subscribedResources: resourcePoolProbes,
    resourceCards: [...cards.values()],
  };
}

export async function describeImageResource(
  deps: { repoRoot: string; loadRegistry: () => ImageRegistrySnapshot },
  resourceId: string,
) {
  const { repoRoot, loadRegistry } = deps;
  const registry = loadRegistry();
  const root = registry.rootConfig;
  const provider = (root ? allImageProviders(root) : configuredImageProviders(registry)).find(
    (entry) => entry.id === resourceId,
  );
  if (provider) return describeImageProviderCard(provider, probeImageProviders([provider])[0]!);

  if (root) {
    const { resources, executors } = pluginRegistryToUnifiedResources(root);
    const entry = resources.find((candidate) => candidate.id === resourceId);
    if (entry) {
      const report = await defaultResourcePluginRegistry.probeEntry(entry, resources, {
        repoRoot,
      });
      const probe = resourceProbeSummary(report);
      const declaredCard = describeResourceFromConfig(
        root,
        resourceId,
        new Map([[resourceId, probe]]),
      );
      if (declaredCard) return declaredCard;
      const tags = defaultResourcePluginRegistry.resolveEffectiveTags(entry);
      return buildResourceCardDetail(buildCardInputFromUnifiedEntry(entry, tags, probe));
    }
    const executor = executors?.[resourceId];
    if (executor) {
      const adapter = defaultRoleExecutorRegistry.get(executor.kind);
      const report = executor.enabled
        ? await adapter?.probe?.({ ...executor, id: resourceId })
        : undefined;
      return buildResourceCardDetail(
        buildCardInputFromExecutor(
          resourceId,
          executor,
          report ? resourceProbeSummary(report) : undefined,
        ),
      );
    }
    const card = describeResourceFromConfig(root, resourceId);
    if (card) return card;
  } else {
    const tool = imageToolSlots(registry).find(({ slot }) => slot.id === resourceId);
    if (tool) {
      const probe = await defaultToolDriverRegistry.probe(resourceId, tool.slot, { repoRoot });
      return buildResourceCardDetail(imageToolCardInput(tool, probe));
    }
    const pack = registry.config.assetPacks.find((candidate) => candidate.id === resourceId);
    if (pack)
      return buildResourceCardDetail(
        probeImageAssetPack(repoRoot, AssetPackPluginSchema.parse(pack)),
      );
  }
  throw new Error(`Unknown resource '${resourceId}'.`);
}

export function resolveReadyImageRoleExecutors(
  deps: { repoRoot: string; configPath: string },
  role: "director" | "workers" | "visual_reviewer",
) {
  try {
    const slot = loadPlatformRoleSlotConfig({
      repoRoot: deps.repoRoot,
      role,
      configPath: deps.configPath,
    });
    if (!slot.enabled) return { enabled: false, readyExecutorIds: [] as string[] };
    const ready = new Set<string>();
    for (const adapter of slot.adapters) {
      if (!adapter.effectiveEnabled || adapter.kind === "deterministic_local") continue;
      if (adapter.kind === "builtin_api") {
        ready.add(adapter.executorId);
        continue;
      }
      const plugin = defaultRoleExecutorRegistry.get(adapter.kind);
      const binary = adapter.executorId === slot.primary ? slot.primaryBinary : undefined;
      if (!plugin?.resolveBinary || plugin.resolveBinary({ binary })) {
        ready.add(adapter.executorId);
      }
    }
    return { enabled: true, readyExecutorIds: [...ready] };
  } catch {
    return { enabled: false, readyExecutorIds: [] as string[] };
  }
}

export function makeImageFailedRunVerifier(
  roleJobManager: PersistedWorkerJobManager,
  projectId: string,
  projectDir?: string,
) {
  return createFailedRunVerifier({
    domain: "image",
    projectId,
    jobManager: roleJobManager,
    loadProvenance: () => (projectDir ? loadImageRoleProvenance(projectDir) : []),
  });
}

export function enqueueAsyncImageRoleJob(
  deps: { roleJobManager: PersistedWorkerJobManager; workspace: ImageWorkspace },
  role: string,
  projectId: string,
  executorId: string | undefined,
  runner: (jobSignal: AbortSignal, jobId: string) => Promise<unknown>,
): ImageToolOutcome {
  const { roleJobManager, workspace } = deps;
  const queued = roleJobManager.createJob({
    projectId,
    domain: "image",
    role,
    executorId: executorId ?? "auto",
  });
  const job = roleJobManager.startJob(queued, async (jobSignal) => {
    try {
      const result = await runner(jobSignal, queued.jobId);
      return { outputMeta: { result } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (workspace.hasProject(projectId)) {
        recordImageRoleProvenance(
          workspace.getProjectPaths(projectId).projectDir,
          defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role:
              role === "image_art_director"
                ? "director"
                : role === "image_critic"
                  ? "visual_reviewer"
                  : "worker",
            roleInstance: role,
            action: `image_async(${role})`,
            roleEnabled: true,
            readyExecutorIds: [],
            usedPlatformRole: true,
            outcome: "failed",
            runId: queued.jobId,
          }).provenance,
        );
      }
      return { status: "failed", error: message };
    }
  });
  return {
    data: {
      async: true,
      job: summarizeAsyncRoleJob(job),
      pollAction: "image_project(action='role_job_status')",
      waitAction: "image_project(action='role_job_wait')",
    },
  };
}

export function loadImageProject(
  workspace: ImageWorkspace,
  repoRoot: string,
  args: { projectId?: string; projectDir?: string },
) {
  const project = workspace.loadProject(EntityIdSchema.parse(args.projectId));
  if (
    args.projectDir &&
    resolveUserProjectDir(args.projectDir, { repoRoot }) !== project.projectDir
  ) {
    throw new Error(`projectDir differs from the directory registered for ${project.projectId}`);
  }
  return project;
}

export function imageSource(
  workspace: ImageWorkspace,
  projectId: string | undefined,
  assetId?: string,
  imagePath?: string,
) {
  if (assetId && imagePath) throw new Error("Pass either assetId or imagePath");
  return assetId
    ? workspace.resolveAssetPath(EntityIdSchema.parse(projectId), assetId)
    : path.resolve(nonempty.parse(imagePath));
}

export function withImages(
  data: unknown,
  returnImage: boolean | undefined,
  imagePaths: string[],
): ImageToolOutcome {
  if (returnImage === false || imagePaths.length === 0) return { data };
  const mimeFor = (filePath: string) => {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    return "image/png";
  };
  return {
    data,
    inlineImages: imagePaths.map((filePath) => ({ path: filePath, mimeType: mimeFor(filePath) })),
  };
}

export function assetOutcome(
  workspace: ImageWorkspace,
  projectId: string,
  returnImage: boolean | undefined,
  asset: { assetId: string },
  extra?: Record<string, unknown>,
) {
  const assetPath = workspace.resolveAssetPath(projectId, asset.assetId);
  const payload = extra
    ? { ...asset, outputPath: assetPath, ...extra }
    : { ...asset, outputPath: assetPath };
  return withImages(payload, returnImage, returnImage === false ? [] : [assetPath]);
}

export function getImageProposal(store: PlatformStore, id: string) {
  const found = store.getProposalBundle(id);
  if (found?.domain !== "image") throw new Error(`Image proposal bundle not found: ${id}`);
  return found;
}

export interface ImageHandlerContext {
  repoRoot: string;
  dataRoot: string;
  configPath: string;
  registryOptions: ImageRegistryOptions;
  skillSearchRoots: string[];
  skillsRoots: string[];
  store: PlatformStore;
  workspace: ImageWorkspace;
  jobLedger: ImageJobLedger;
  roleJobManager: PersistedWorkerJobManager;
  defaultsStore: ImageDefaultsStore;
  loadRegistry: () => ImageRegistrySnapshot;
  activeSkills: () => ReturnType<typeof discoverDomainSkills>;
  roster: () => ReturnType<typeof buildRoleExecutionRoster>;
  configuredImageProviders: (registry?: ImageRegistrySnapshot) => DiffusionProviderPlugin[];
  inspectImageResources: () => ReturnType<typeof inspectImageResources>;
  describeImageResource: (resourceId: string) => ReturnType<typeof describeImageResource>;
  resolveReadyImageRoleExecutors: (role: "director" | "workers" | "visual_reviewer") => {
    enabled: boolean;
    readyExecutorIds: string[];
  };
  makeImageFailedRunVerifier: (
    projectId: string,
    projectDir?: string,
  ) => ReturnType<typeof createFailedRunVerifier>;
  enqueueAsyncImageRoleJob: (
    role: string,
    projectId: string,
    executorId: string | undefined,
    runner: (jobSignal: AbortSignal, jobId: string) => Promise<unknown>,
  ) => ImageToolOutcome;
  loadProject: (args: { projectId?: string; projectDir?: string }) => ImageProjectState;
  imageSource: (projectId: string | undefined, assetId?: string, imagePath?: string) => string;
  assetOutcome: (
    projectId: string,
    returnImage: boolean | undefined,
    asset: { assetId: string },
    extra?: Record<string, unknown>,
  ) => ImageToolOutcome;
  withImages: (
    data: unknown,
    returnImage: boolean | undefined,
    imagePaths: string[],
  ) => ImageToolOutcome;
  imageProposal: (id: string) => ReturnType<typeof getImageProposal>;
}
